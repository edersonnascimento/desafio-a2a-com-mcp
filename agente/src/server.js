// Agente "Central de Salas": host MCP por dentro, servidor A2A v1.0 por fora.
// Sem LLM: o pedido tem formato fixo e a decisao e por regra.
// A ponte: input_required do MCP vira TASK_STATE_INPUT_REQUIRED; o requestState
// fica guardado na Task e volta ecoado no retry, com id JSON-RPC novo.
import http from "node:http";
import { randomBytes } from "node:crypto";
import { ClienteMCP, textoDeResultado } from "./mcp.js";

const PORTA = Number(process.env.PORT ?? 7300);
const mcp = new ClienteMCP();

const hex = (n) => randomBytes(n).toString("hex");
const novoId = (prefixo) => `${prefixo}-${hex(6)}`;

const TERMINAIS = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_CANCELED", "TASK_STATE_FAILED"]);

/** Versao da politica lida do resource politica://uso na descoberta (spec L210). */
let versaoPolitica = "";

/** Tasks em memoria: identidade, estado, historico, artifacts e o estado MRTR pendente. */
const tarefas = new Map();

function criarTarefa() {
  return {
    id: novoId("task"),
    contextId: novoId("ctx"),
    status: { state: "TASK_STATE_SUBMITTED" },
    history: [],
    artifacts: [],
    mcp: null, // { chave, requestState, enum, traceparent } enquanto pausada
    traceparent: null,
  };
}

function mensagemAgente(tarefa, texto) {
  return {
    messageId: novoId("msg"),
    role: "ROLE_AGENT",
    parts: [{ text: texto }],
    taskId: tarefa.id,
    contextId: tarefa.contextId,
  };
}

function definirEstado(tarefa, estado, mensagem) {
  tarefa.status = { state: estado };
  if (mensagem) {
    tarefa.status.message = mensagemAgente(tarefa, mensagem);
    tarefa.history.push(tarefa.status.message);
  }
}

function adicionarUsuario(tarefa, message) {
  tarefa.history.push({ ...message, taskId: tarefa.id, contextId: tarefa.contextId });
}

function artifactReserva(tarefa, structuredContent, politica) {
  // Campos do contrato (spec L323) mais `reservado`, exigido pela suite de
  // QA (QA-46). Campos internos como `motivo` nao vazam para o wire.
  tarefa.artifacts.push({
    artifactId: novoId("art"),
    name: "reserva",
    parts: [{
      text: JSON.stringify({
        reserva: structuredContent.reserva,
        sala: structuredContent.sala,
        inicio: structuredContent.inicio,
        fim: structuredContent.fim,
        responsavel: structuredContent.responsavel,
        politica,
        reservado: structuredContent.reservado,
      }),
    }],
  });
}

/** A Task exposta no wire: nunca carrega requestState, pedido nem traceparent interno. */
function publica(tarefa) {
  return {
    id: tarefa.id,
    contextId: tarefa.contextId,
    status: tarefa.status,
    history: tarefa.history,
    artifacts: tarefa.artifacts,
  };
}

function extrairEnum(inputRequests, chave) {
  const params = inputRequests?.[chave]?.params ?? {};
  const campo = params.requestedSchema?.properties?.sala ?? {};
  return campo.enum ?? (campo.const ? [campo.const] : []);
}

const PEDIDO = /^reservar sala=(\S+) inicio=(\S+) fim=(\S+) responsavel=(\S+)/;
const ESCOLHA = /^escolha=(\S+)/;

/** Chama o MCP e devolve { ok, resultado, erro } sem decidir dominio no agente. */
async function chamarMcp(fn, traceparent) {
  try {
    const corpo = await fn(traceparent);
    if (corpo.error) return { erro: corpo.error.message ?? "erro MCP" };
    const resultado = corpo.result ?? {};
    if (resultado.isError) return { erro: textoDeResultado(resultado) };
    return { resultado };
  } catch (e) {
    return { erro: `falha ao falar com o servidor MCP: ${e.message}` };
  }
}

/** Monta o request MCP de retry MRTR: mesmo pedido, inputResponses e requestState ecoado. */
function montarRetry(tarefa, inputResponse) {
  const { chave, requestState } = tarefa.mcp ?? {};
  const { sala, inicio, fim, responsavel } = tarefa.pedido ?? {};
  return {
    name: "reservar_sala",
    arguments: { sala, inicio, fim, responsavel },
    inputResponses: { [chave]: inputResponse },
    requestState,
  };
}

async function processarNovoPedido(tarefa, textoPedido, traceparent) {
  tarefa.traceparent = traceparent ?? tarefa.traceparent;
  if (!tarefa.pedido) {
    // Spec L209: a Task transita por SUBMITTED e WORKING antes de qualquer estado terminal.
    definirEstado(tarefa, "TASK_STATE_WORKING");
    definirEstado(tarefa, "TASK_STATE_FAILED", `Pedido invalido: ${textoPedido}`);
    return;
  }
  definirEstado(tarefa, "TASK_STATE_WORKING");

  const { resultado, erro } = await chamarMcp(
    (tp) => mcp.reservar(tarefa.pedido, { traceparent: tp }),
    tarefa.traceparent,
  );
  concluirChamada(tarefa, resultado, erro);
}

/** Conclui uma chamada de reserva (nova ou retomada): pausa, conclui ou falha. */
function concluirChamada(tarefa, resultado, erro) {
  if (erro) {
    tarefa.mcp = null;
    definirEstado(tarefa, "TASK_STATE_FAILED", erro);
    return;
  }
  if (resultado?.resultType === "input_required") {
    const chave = Object.keys(resultado.inputRequests ?? {})[0];
    const enumSalas = extrairEnum(resultado.inputRequests, chave);
    tarefa.mcp = { chave, requestState: resultado.requestState, enum: enumSalas };
    definirEstado(tarefa, "TASK_STATE_INPUT_REQUIRED", `alternativas: ${enumSalas.join(", ")}`);
    return;
  }
  const estruturado = resultado?.structuredContent ?? {};
  if (estruturado.reservado) {
    tarefa.mcp = null;
    artifactReserva(tarefa, estruturado, versaoPolitica);
    definirEstado(tarefa, "TASK_STATE_COMPLETED", `Reserva ${estruturado.reserva} confirmada na ${estruturado.sala}.`);
  } else {
    tarefa.mcp = null;
    definirEstado(tarefa, "TASK_STATE_CANCELED", estruturado.motivo ? `Reserva recusada: ${estruturado.motivo}.` : "Reserva recusada.");
  }
}

async function processarContinuacao(tarefa, textoPedido, traceparent) {
  if (traceparent) tarefa.traceparent = traceparent;
  const m = textoPedido.match(ESCOLHA);
  const escolha = m?.[1];
  const { enum: enumSalas } = tarefa.mcp ?? {};

  if (!escolha || !enumSalas?.includes(escolha)) {
    // Fora do enum (ou sem escolha): mantem a pausa e repete as alternativas.
    definirEstado(tarefa, "TASK_STATE_INPUT_REQUIRED", `alternativas: ${(enumSalas ?? []).join(", ")}`);
    return;
  }

  definirEstado(tarefa, "TASK_STATE_WORKING");
  const params = montarRetry(tarefa, { action: "accept", content: { sala: escolha } });
  const { resultado, erro } = await chamarMcp(
    // Retry MRTR: mesmo pedido, id JSON-RPC novo, inputResponses e requestState ecoado.
    (tp) => mcp.chamar("tools/call", params, { traceparent: tp, nome: "reservar_sala" }),
    tarefa.traceparent,
  );
  concluirChamada(tarefa, resultado, erro);
}

async function processarRecusa(tarefa) {
  definirEstado(tarefa, "TASK_STATE_WORKING");
  const params = montarRetry(tarefa, { action: "decline" });
  const { resultado, erro } = await chamarMcp(
    // Retry MRTR: mesmo pedido, id JSON-RPC novo, inputResponses e requestState ecoado.
    (tp) => mcp.chamar("tools/call", params, { traceparent: tp, nome: "reservar_sala" }),
    tarefa.traceparent,
  );
  if (erro) {
    concluirChamada(tarefa, null, erro);
    return;
  }
  tarefa.mcp = null;
  definirEstado(tarefa, "TASK_STATE_CANCELED", "Reserva recusada pelo usuario.");
}

async function tratarSendMessage(params, traceparent) {
  const message = params?.message ?? {};
  const texto = (message.parts ?? []).map((p) => p.text ?? "").join(" ").trim();

  if (!message.taskId) {
    const tarefa = criarTarefa();
    tarefas.set(tarefa.id, tarefa);
    adicionarUsuario(tarefa, message);
    tarefa.pedido = (() => {
      const m = texto.match(PEDIDO);
      return m ? { sala: m[1], inicio: m[2], fim: m[3], responsavel: m[4] } : null;
    })();
    await processarNovoPedido(tarefa, texto, traceparent);
    return { task: publica(tarefa) };
  }

  const tarefa = tarefas.get(message.taskId);
  if (!tarefa) {
    const e = new Error(`Task nao encontrada: ${message.taskId}`);
    e.code = -32602;
    throw e;
  }
  if (TERMINAIS.has(tarefa.status.state)) {
    const e = new Error(`Task em estado terminal (${tarefa.status.state}) nao aceita novas mensagens.`);
    e.code = -32602;
    throw e;
  }
  adicionarUsuario(tarefa, message);

  if (tarefa.status.state !== "TASK_STATE_INPUT_REQUIRED" || !tarefa.mcp) {
    const e = new Error(`Task em estado ${tarefa.status.state} sem pedido de informacao pendente.`);
    e.code = -32602;
    throw e;
  }

  const escolha = texto.match(ESCOLHA)?.[1];
  if (escolha === "recusar") {
    await processarRecusa(tarefa);
  } else {
    await processarContinuacao(tarefa, texto, traceparent);
  }
  return { task: publica(tarefa) };
}

function tratarGetTask(params) {
  const tarefa = tarefas.get(params?.id);
  if (!tarefa) {
    const e = new Error(`Task nao encontrada: ${params?.id}`);
    e.code = -32602;
    throw e;
  }
  return { task: publica(tarefa) };
}

function cardAgente(host) {
  const base = `http://${host}`;
  return {
    name: "Central de Salas",
    description: "Reserva salas de reuniao da Hill Valley Tech.",
    provider: { organization: "Hill Valley Tech", url: "https://hillvalley.example" },
    version: "1.0.0",
    supportedInterfaces: [{ url: `${base}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [
      {
        id: "reservar-sala",
        name: "Reservar sala",
        description: "Reserva uma sala em um intervalo. Se houver conflito, pergunta qual alternativa usar.",
        tags: ["salas", "agenda"],
        inputModes: ["text/plain"],
        outputModes: ["text/plain"],
        examples: [
          "reservar sala=sala-garagem inicio=2026-11-03T14:00:00-03:00 fim=2026-11-03T15:00:00-03:00 responsavel=Marty",
        ],
      },
    ],
  };
}

const servidor = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const responderJson = (status, objeto) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(objeto));
  };

  if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") {
    responderJson(200, cardAgente(req.headers.host ?? `localhost:${PORTA}`));
    return;
  }

  if (req.method === "POST" && url.pathname === "/a2a") {
    let corpo;
    try {
      corpo = JSON.parse(await new Response(req).text());
    } catch {
      corpo = null;
    }
    const id = corpo?.id ?? null;
    const responder = responderJson;
    if (!corpo || corpo.jsonrpc !== "2.0" || !corpo.method) {
      responder(400, { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    try {
      let resultado;
      if (corpo.method === "SendMessage") {
        resultado = await tratarSendMessage(corpo.params ?? {}, req.headers.traceparent ?? null);
      } else if (corpo.method === "GetTask") {
        resultado = tratarGetTask(corpo.params ?? {});
      } else {
        throw Object.assign(new Error(`Method not found: ${corpo.method}`), { code: -32601 });
      }
      responder(200, { jsonrpc: "2.0", id, result: resultado });
    } catch (e) {
      responder(200, { jsonrpc: "2.0", id, error: { code: e.code ?? -32603, message: e.message } });
    }
    return;
  }

  if (url.pathname === "/a2a") {
    responderJson(405, { jsonrpc: "2.0", id: null, error: { code: -32601, message: "Method not allowed" } });
    return;
  }
  responderJson(404, { error: "not found" });
});

// Descoberta em runtime contra o servidor MCP antes de servir: tools/list e a
// leitura da politica (versao usada no artifact). Reprovado cedo e visivel.
async function descobrir() {
  const ultimoErro = { e: null };
  for (let tentativa = 1; tentativa <= 30; tentativa++) {
    try {
      const ferramentas = await mcp.descobrirFerramentas();
      const { versao } = await mcp.lerPolitica();
      console.error(`[agente] ferramentas discoveradas: ${ferramentas.join(", ")}; politica ${versao}`);
      return versao;
    } catch (e) {
      ultimoErro.e = e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  console.error(`[agente] servidor MCP indisponivel: ${ultimoErro.e.message}`);
  process.exit(1);
}

descobrir().then((versao) => {
  versaoPolitica = versao;
  servidor.listen(PORTA, () => {
    console.error(`[agente] A2A em http://localhost:${PORTA}/a2a (card em /.well-known/agent-card.json)`);
  });
});

for (const sinal of ["SIGINT", "SIGTERM"]) {
  process.on(sinal, () => process.exit(0));
}
// Servidor MCP da Central de Salas (desafio "A Ponte").
// Streamable HTTP sem sessao na porta 7301, caminho /mcp, revisao 2026-07-28.
// SDK oficial @modelcontextprotocol/server v2 (ESM, Node 20+).
import http from "node:http";
import { McpServer, createMcpHandler, createRequestStateCodec, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";
import {
  SALAS, POLITICA_TEXTO, POLITICA_VERSAO, reservas,
  ErroExecucao, validarPedido, conflitos, alternativas, criarReserva,
} from "./dominio.js";

const PORTA = Number(process.env.PORT ?? 7301);
const CHAVE_ELICITACAO = "__main__:escolha_de_sala";
const SEM_ALTERNATIVAS = "Sem alternativas disponiveis no intervalo";

// ---------------------------------------------------------------------------
// Segredo de integridade do requestState: nunca hardcoded e nunca persistido
// em disco. Vem exclusivamente da variavel de ambiente REQUEST_STATE_SECRET,
// com no minimo 32 bytes; sem ela (ou curta demais) o servidor falha na
// inicializacao (spec L183/L353).
// ---------------------------------------------------------------------------
function carregarSegredo() {
  const segredo = process.env.REQUEST_STATE_SECRET;
  if (!segredo || Buffer.byteLength(segredo, "utf8") < 32) {
    console.error("[mcp] REQUEST_STATE_SECRET ausente ou com menos de 32 bytes: o servidor nao sobe sem a chave de integridade do requestState.");
    process.exit(1);
  }
  return segredo;
}

const codec = createRequestStateCodec({ key: carregarSegredo(), ttlSeconds: 900 });

// ---------------------------------------------------------------------------
// Ferramentas
// ---------------------------------------------------------------------------
function textoJson(obj) {
  return [{ type: "text", text: JSON.stringify(obj, null, 2) }];
}

function registrarFerramentas(server) {
  server.registerTool(
    "listar_salas",
    {
      title: "Listar salas",
      description: "Lista as salas de reuniao da Hill Valley Tech.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        salas: z.array(z.object({
          id: z.string(), nome: z.string(), capacidade: z.number(), recursos: z.array(z.string()),
        })),
      }),
    },
    () => {
      const structuredContent = { salas: SALAS };
      return { content: textoJson(structuredContent), structuredContent };
    },
  );

  const schemaIntervalo = {
    inicio: z.string().describe("Inicio do intervalo, ISO 8601 com offset de Sao Paulo."),
    fim: z.string().describe("Fim do intervalo, ISO 8601 com offset de Sao Paulo."),
  };

  server.registerTool(
    "consultar_disponibilidade",
    {
      title: "Consultar disponibilidade",
      description: "Diz se uma sala esta livre em um intervalo e, se nao estiver, lista as reservas em conflito.",
      inputSchema: z.object({ sala: z.string(), ...schemaIntervalo }),
      outputSchema: z.object({
        livre: z.boolean(),
        sala: z.string(),
        inicio: z.string(),
        fim: z.string(),
        conflitos: z.array(z.object({
          id: z.string(), inicio: z.string(), fim: z.string(), responsavel: z.string(),
        })),
      }),
    },
    ({ sala, inicio, fim }) => {
      validarPedido({ sala, inicio, fim });
      const emConflito = conflitos(sala, new Date(inicio), new Date(fim));
      const structuredContent = {
        livre: emConflito.length === 0,
        sala, inicio, fim,
        conflitos: emConflito.map(({ id, inicio: a, fim: b, responsavel: r }) => ({ id, inicio: a, fim: b, responsavel: r })),
      };
      return { content: textoJson(structuredContent), structuredContent };
    },
  );

  server.registerTool(
    "reservar_sala",
    {
      title: "Reservar sala",
      description: "Reserva uma sala em um intervalo. Se o intervalo conflitar com reserva existente, pede (MRTR) qual sala alternativa usar.",
      inputSchema: z.object({
        sala: z.string(),
        responsavel: z.string(),
        ...schemaIntervalo,
      }),
      outputSchema: z.object({
        reserva: z.string().nullable(),
        reservado: z.boolean(),
        sala: z.string().nullable(),
        inicio: z.string().nullable(),
        fim: z.string().nullable(),
        responsavel: z.string().nullable(),
        politica: z.string().nullable(),
        motivo: z.string().nullable().optional(),
      }),
    },
    async (args, ctx) => {
      const selado = ctx.mcpReq.requestState();

      // ----- Rodada de retry: reconstruir o pedido a partir do estado selado.
      if (selado && typeof selado === "object") {
        const resposta = inputResponse(ctx.mcpReq.inputResponses, CHAVE_ELICITACAO);
        const acao = resposta?.action;

        if (acao === "decline" || acao === "cancel") {
          const structuredContent = {
            reserva: null, reservado: false, sala: null, inicio: null, fim: null,
            responsavel: null, politica: null, motivo: "recusado",
          };
          return { content: textoJson(structuredContent), structuredContent };
        }

        const escolhida = resposta?.content?.sala;
        const permitidas = Array.isArray(selado.alternativas) ? selado.alternativas : [];
        // Escolha fora do enum: re-pausa com as mesmas alternativas, sem
        // inventar mensagem de erro fora da lista fechada da spec.
        if (!permitidas.includes(escolhida)) {
          return pausarOuErro(ctx, selado, permitidas);
        }
        // Argumentos reenviados pelo cliente nao sao confiaveis: vencem os selados.
        const { reserva, alts } = tentarReservar(
          { ...camposPedido(selado), sala: escolhida },
          selado.sala,
        );
        if (reserva) return resultadoReserva(reserva);
        return pausarOuErro(ctx, selado, alts);
      }

      // ----- Pedido novo: valida politica, resolve conflito ou reserva.
      validarPedido(args);

      // Conflito com reserva existente: ciclo MRTR.
      // A capability de elicitation em form mode e exigida pelo proprio SDK
      // (MissingRequiredClientCapabilityError -> -32021 + HTTP 400) quando o
      // inputRequired.elicit e construido sem a capability no envelope.
      const { reserva, alts } = tentarReservar(camposPedido(args));
      if (reserva) return resultadoReserva(reserva);
      return pausarOuErro(ctx, args, alts);
    },
  );
}

/** Os quatro campos do pedido, sem campos internos como `alternativasDe`. */
function camposPedido({ sala, inicio, fim, responsavel }) {
  return { sala, inicio, fim, responsavel };
}

// Tenta reservar: sem conflito, cria no mesmo tick do event loop e devolve
// { reserva, alts: [] } (invariante: uma sala nao tem duas reservas sobrepostas);
// com conflito, devolve { reserva: null, alts } — as alternativas checam em alternativasDe.
function tentarReservar(pedido, alternativasDe) {
  const i = new Date(pedido.inicio);
  const f = new Date(pedido.fim);
  if (conflitos(pedido.sala, i, f).length === 0) {
    return { reserva: criarReserva(pedido), alts: [] };
  }
  return { reserva: null, alts: alternativas(alternativasDe ?? pedido.sala, i, f) };
}

// Sem alternativas, o erro canonico da spec; com elas, pausa o pedido (MRTR).
function pausarOuErro(ctx, selado, alts) {
  if (alts.length === 0) throw new ErroExecucao(SEM_ALTERNATIVAS);
  return pausarPorAlternativas(ctx, selado, alts);
}

// Pausa o pedido (MRTR) com um novo requestState e elicitation para as alternativas dadas.
async function pausarPorAlternativas(ctx, selado, alts) {
  const requestState = await codec.mint({
    ...camposPedido(selado),
    alternativas: alts,
  }, ctx);

  const elicitation = inputRequired.elicit({
    message: "A sala pedida esta ocupada nesse intervalo. Escolha uma alternativa.",
    mode: "form",
    requestedSchema: z.object({
      sala: z.enum(alts).describe("Sala alternativa escolhida"),
    }),
  });

  return inputRequired({
    requestState,
    inputRequests: { [CHAVE_ELICITACAO]: elicitation },
  });
}

function resultadoReserva(reserva) {
  // Suporte concluido: os 7 campos do contrato (spec L169). `motivo` so existe
  // no caminho de recusa (spec L154).
  const structuredContent = {
    reserva: reserva.id,
    reservado: true,
    sala: reserva.sala,
    inicio: reserva.inicio,
    fim: reserva.fim,
    responsavel: reserva.responsavel,
    politica: POLITICA_VERSAO,
  };
  return { content: textoJson(structuredContent), structuredContent };
}

// ---------------------------------------------------------------------------
// Resource
// ---------------------------------------------------------------------------
function registrarRecursos(server) {
  server.registerResource(
    "Politica de uso",
    "politica://uso",
    {
      title: "Politica de uso das salas",
      description: "Politica de uso das salas de reuniao da Hill Valley Tech.",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [{ uri: uri.toString(), mimeType: "text/markdown", text: POLITICA_TEXTO }],
    }),
  );
}

// ---------------------------------------------------------------------------
// HTTP: um handler MCP sem sessao; cada request recebe uma instancia nova.
// ---------------------------------------------------------------------------
function novaInstancia() {
  const server = new McpServer(
    { name: "central-de-salas", version: "1.0.0" },
    {
      capabilities: { tools: {}, resources: {} },
      requestState: { verify: (state, ctx) => codec.verify(state, ctx) },
    },
  );
  registrarFerramentas(server);
  registrarRecursos(server);
  return server;
}

const handler = createMcpHandler(novaInstancia, {
  legacy: "reject",
  responseMode: "json",
  onerror: (e) => console.error("[mcp] erro:", e?.message ?? e),
});
const nodeHandler = toNodeHandler(handler);

const servidor = http.createServer(async (req, res) => {
  const responderJson = (status, objeto) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(objeto));
  };
  if (req.method === "POST" && (req.url === "/mcp" || req.url?.startsWith("/mcp?"))) {
    // Registra no stderr o minimo exigido: metodo, id e traceparent (quando vier).
    let corpo;
    try {
      const bruto = await new Response(req).text();
      corpo = JSON.parse(bruto);
    } catch {
      corpo = null;
    }
    if (corpo && typeof corpo === "object" && corpo.method) {
      const meta = corpo.params?._meta ?? {};
      console.error(`[mcp] ${corpo.method} id=${corpo.id ?? "-"} traceparent=${meta.traceparent ?? "-"}`);
    }
    await nodeHandler(req, res, corpo ?? undefined);
    return;
  }
  if (req.url?.startsWith("/mcp")) {
    // Streamable HTTP stateless: sem canal de leitura do servidor.
    responderJson(405, { jsonrpc: "2.0", error: { code: -32601, message: "Method not allowed." }, id: null });
    return;
  }
  responderJson(404, { jsonrpc: "2.0", error: { code: -32601, message: "Not found" }, id: null });
});

servidor.listen(PORTA, () => {
  console.error(`[mcp] servidor MCP em http://localhost:${PORTA}/mcp (politica ${POLITICA_VERSAO})`);
});

for (const sinal of ["SIGINT", "SIGTERM"]) {
  process.on(sinal, () => {
    handler.close().finally(() => process.exit(0));
  });
}
// Servidor MCP da Central de Salas (desafio "A Ponte").
// Streamable HTTP sem sessao na porta 7301, caminho /mcp, revisao 2026-07-28.
// SDK oficial @modelcontextprotocol/server v2 (ESM, Node 20+).
import http from "node:http";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { McpServer, createMcpHandler, createRequestStateCodec, inputRequired, inputResponse } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";
import {
  SALAS, POLITICA_TEXTO, POLITICA_VERSAO, reservas,
  ErroExecucao, validarPedido, conflitos, alternativas, criarReserva,
} from "./dominio.js";

const PORTA = Number(process.env.PORT ?? 7301);
const CHAVE_ELICITACAO = "__main__:escolha_de_sala";

// ---------------------------------------------------------------------------
// Segredo de integridade do requestState: nunca hardcoded. Vem de
// REQUEST_STATE_SECRET (>= 32 bytes); sem a variavel, um segredo aleatorio e
// persistido em arquivo local (gitignored) para sobreviver a restarts.
// ---------------------------------------------------------------------------
function carregarSegredo() {
  const doEnv = process.env.REQUEST_STATE_SECRET;
  if (doEnv && doEnv.length >= 32) return doEnv;
  if (doEnv) {
    console.error("[mcp] REQUEST_STATE_SECRET com menos de 32 bytes; ignorada.");
  }
  const arquivo = new URL("../.secret-request-state", import.meta.url);
  try {
    const salvo = fs.readFileSync(arquivo, "utf8").trim();
    if (salvo.length >= 32) return salvo;
  } catch { /* primeira execucao */ }
  const gerado = randomBytes(32).toString("hex");
  fs.writeFileSync(arquivo, gerado, { mode: 0o600 });
  console.error("[mcp] REQUEST_STATE_SECRET ausente: gerado segredo aleatorio em servidor-mcp/.secret-request-state (defina a variavel de ambiente para controle total).");
  return gerado;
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
      validarPedido({ sala, inicio, fim, responsavel: "consulta" });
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
        motivo: z.string().nullable(),
      }),
    },
    async (args, ctx) => {
      const selado = ctx.mcpReq.requestState();

      // ----- Rodada de retry: reconstruir o pedido a partir do estado selado.
      if (selado && typeof selado === "object") {
        const resposta = inputResponse(ctx.mcpReq.inputResponses, selado.chave ?? CHAVE_ELICITACAO);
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
        if (!permitidas.includes(escolhida)) {
          throw new ErroExecucao(`Alternativa invalida: ${escolhida ?? "ausente"}`);
        }
        // A alternativa pode ter sido ocupada entre a pausa e o retry: revalida o
        // conflito antes de reservar (invariante: uma sala nao tem duas reservas
        // sobrepostas). Checagem e criacao acontecem no mesmo tick do event loop.
        const i = new Date(selado.inicio);
        const f = new Date(selado.fim);
        if (conflitos(escolhida, i, f).length === 0) {
          // Argumentos reenviados pelo cliente nao sao confiaveis: vencem os selados.
          return resultadoReserva(criarReserva({
            sala: escolhida,
            inicio: selado.inicio,
            fim: selado.fim,
            responsavel: selado.responsavel,
          }));
        }
        const alts = alternativas(selado.sala, i, f);
        if (alts.length === 0) {
          throw new ErroExecucao("Sem alternativas disponiveis no intervalo");
        }
        return pausarPorAlternativas(ctx, selado, alts);
      }

      // ----- Pedido novo: valida politica, resolve conflito ou reserva.
      validarPedido(args);
      const { i, f } = { i: new Date(args.inicio), f: new Date(args.fim) };

      if (conflitos(args.sala, i, f).length === 0) {
        return resultadoReserva(criarReserva({
          sala: args.sala, inicio: args.inicio, fim: args.fim, responsavel: args.responsavel,
        }));
      }

      // Conflito com reserva existente: ciclo MRTR.
      // A capability de elicitation em form mode e exigida pelo proprio SDK
      // (MissingRequiredClientCapabilityError -> -32021 + HTTP 400) quando o
      // inputRequired.elicit e construido sem a capability no envelope.
      const alts = alternativas(args.sala, i, f);
      if (alts.length === 0) {
        throw new ErroExecucao("Sem alternativas disponiveis no intervalo");
      }
      return pausarPorAlternativas(
        ctx,
        { sala: args.sala, inicio: args.inicio, fim: args.fim, responsavel: args.responsavel },
        alts,
      );
    },
  );
}

// Pausa o pedido (MRTR) com um novo requestState e elicitation para as alternativas dadas.
async function pausarPorAlternativas(ctx, selado, alts) {
  const requestState = await codec.mint({
    sala: selado.sala,
    inicio: selado.inicio,
    fim: selado.fim,
    responsavel: selado.responsavel,
    alternativas: alts,
    chave: CHAVE_ELICITACAO,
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
  const structuredContent = {
    reserva: reserva.id,
    reservado: true,
    sala: reserva.sala,
    inicio: reserva.inicio,
    fim: reserva.fim,
    responsavel: reserva.responsavel,
    politica: POLITICA_VERSAO,
    motivo: null,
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
  if (req.method === "GET" && req.url?.startsWith("/mcp")) {
    // Streamable HTTP stateless: sem canal de leitura do servidor.
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32601, message: "Method not allowed." }, id: null }));
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32601, message: "Not found" }, id: null }));
});

servidor.listen(PORTA, () => {
  console.error(`[mcp] servidor MCP em http://localhost:${PORTA}/mcp (politica ${POLITICA_VERSAO})`);
});

for (const sinal of ["SIGINT", "SIGTERM"]) {
  process.on(sinal, () => {
    handler.close().finally(() => process.exit(0));
  });
}
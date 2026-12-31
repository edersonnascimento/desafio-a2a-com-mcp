// Cliente MCP do agente: HTTP puro (Streamable HTTP, revisao 2026-07-28).
// O agente enxerga o input_required cru: nada de callback de elicitation no
// cliente, que fecharia o ciclo sem pausar a Task A2A.
import { randomUUID } from "node:crypto";

const PROTOCOLO = "2026-07-28";

export class ClienteMCP {
  constructor(url = process.env.MCP_URL ?? "http://localhost:7301/mcp") {
    this.url = url;
  }

  /** Um request MCP completo: _meta obrigatorio, headers espelhados, id novo por chamada. */
  async chamar(metodo, params, { traceparent, nome } = {}) {
    const meta = {
      "io.modelcontextprotocol/protocolVersion": PROTOCOLO,
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    };
    if (traceparent) meta.traceparent = traceparent;
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOLO,
      "Mcp-Method": metodo,
    };
    if (nome) headers["Mcp-Name"] = nome;
    const resposta = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: metodo, params: { ...params, _meta: meta } }),
    });
    return resposta.json();
  }

  /** Descoberta em runtime: as ferramentas vivem no servidor, nao no codigo do agente. */
  async descobrirFerramentas() {
    const corpo = await this.chamar("tools/list", {});
    if (corpo.error) throw new Error(`tools/list falhou: ${corpo.error.message}`);
    return (corpo.result?.tools ?? []).map((t) => t.name);
  }

  /** Le a politica e extrai a versao declarada na primeira linha. */
  async lerPolitica() {
    const corpo = await this.chamar("resources/read", { uri: "politica://uso" }, { nome: "politica://uso" });
    if (corpo.error) throw new Error(`resources/read falhou: ${corpo.error.message}`);
    const texto = (corpo.result?.contents ?? [])[0]?.text ?? "";
    const versao = (texto.match(/versao:\s*(\S+)/) || [])[1] ?? "";
    return { texto, versao };
  }

  reservar({ sala, inicio, fim, responsavel }, opcoes = {}) {
    return this.chamar(
      "tools/call",
      { name: "reservar_sala", arguments: { sala, inicio, fim, responsavel } },
      { ...opcoes, nome: "reservar_sala" },
    );
  }

  /** Retry MRTR: mesmo pedido, id JSON-RPC novo, inputResponses e requestState ecoado. */
  retomarReserva(params, opcoes = {}) {
    return this.chamar("tools/call", params, { ...opcoes, nome: "reservar_sala" });
  }
}

export function textoDeResultado(resultado) {
  return (resultado?.content ?? []).map((p) => p.text ?? "").join(" ");
}
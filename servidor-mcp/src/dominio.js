// Dominio das salas: dados fixos do starter (somente leitura) e regras de negocio.
// As regras vivem AQUI, no servidor MCP. O agente so traduz protocolo.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const DADOS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dados");

export const SALAS = JSON.parse(readFileSync(path.join(DADOS, "salas.json"), "utf8"));
export const POLITICA_TEXTO = readFileSync(path.join(DADOS, "politica-de-uso.md"), "utf8");
// Spec L195: a versao e a declarada na primeira linha da politica.
const PRIMEIRA_LINHA_POLITICA = POLITICA_TEXTO.split(/\r?\n/, 1)[0] ?? "";
export const POLITICA_VERSAO = (PRIMEIRA_LINHA_POLITICA.match(/^versao:\s*(\S+)/) || [])[1] ?? "";

// Reservas em memoria: visiveis entre chamadas do mesmo processo, sem sobreviver a restart.
export const reservas = JSON.parse(readFileSync(path.join(DADOS, "reservas.json"), "utf8"));

let proximoNumero =
  reservas.reduce((max, r) => Math.max(max, Number.parseInt(r.id.replace(/\D/g, ""), 10) || 0), 0) + 1;

export class ErroExecucao extends Error {}

function salaPorId(id) {
  return SALAS.find((s) => s.id === id);
}

function parseHora(iso) {
  const d = new Date(iso);
  // A spec fecha a lista de mensagens de erro e nao preve uma para data
  // malformada; o erro canonico de intervalo e o mais proximo.
  if (Number.isNaN(d.getTime())) throw new ErroExecucao("Intervalo invalido: fim deve ser posterior a inicio");
  return d;
}

// Hora local de Sao Paulo (-03:00) em minutos desde a meia-noite.
function minutosSp(d) {
  const partes = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const h = Number(partes.find((p) => p.type === "hour").value);
  const m = Number(partes.find((p) => p.type === "minute").value);
  return (h === 24 ? 0 : h) * 60 + m;
}

/**
 * Valida um pedido de reserva contra a politica. Lanca ErroExecucao com as
 * mensagens exatas que o validador exige.
 */
export function validarPedido({ sala, inicio, fim }) {
  if (!salaPorId(sala)) throw new ErroExecucao(`Sala inexistente: ${sala}`);
  const i = parseHora(inicio);
  const f = parseHora(fim);
  if (f.getTime() <= i.getTime()) throw new ErroExecucao("Intervalo invalido: fim deve ser posterior a inicio");
  const ini = minutosSp(i);
  const fimMin = minutosSp(f);
  // Janela 08:00-20:00 para inicio E fim (spec L139): rejeita tambem pedidos
  // que comecam apos as 20:00 ou terminam antes das 08:00 (travessia da meia-noite).
  if (ini < 8 * 60 || ini > 20 * 60 || fimMin > 20 * 60 || fimMin < 8 * 60)
    throw new ErroExecucao("Fora da janela de uso: a politica permite reservas entre 08:00 e 20:00");
  if (f.getTime() - i.getTime() > 2 * 60 * 60 * 1000)
    throw new ErroExecucao("Duracao acima do limite: a politica permite no maximo 2 horas");
  return { i, f };
}

export function conflitos(salaId, i, f) {
  return reservas.filter(
    (r) => r.sala === salaId && new Date(r.inicio).getTime() < f.getTime() && new Date(r.fim).getTime() > i.getTime(),
  );
}

/**
 * Salas livres no intervalo com capacidade igual ou maior que a pedida, no
 * maximo 3, ordenadas por capacidade crescente e empate por id alfabetico.
 */
export function alternativas(salaPedida, i, f) {
  const capacidade = salaPorId(salaPedida)?.capacidade ?? 0;
  return SALAS.filter((s) => s.capacidade >= capacidade && conflitos(s.id, i, f).length === 0)
    .sort((a, b) => a.capacidade - b.capacidade || a.id.localeCompare(b.id))
    .slice(0, 3)
    .map((s) => s.id);
}

export function criarReserva({ sala, inicio, fim, responsavel }) {
  const id = `res-${String(proximoNumero++).padStart(4, "0")}`;
  const reserva = { id, sala, inicio, fim, responsavel };
  reservas.push(reserva);
  return reserva;
}
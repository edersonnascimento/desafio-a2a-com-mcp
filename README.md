# A Ponte: um agente A2A com MCP por dentro

Central de Salas da Hill Valley Tech: um **servidor MCP** (Streamable HTTP, porta
7301, caminho `/mcp`) com três tools, o resource `politica://uso` e o ciclo
completo de MRTR na tool `reservar_sala`; e um **agente** que é host MCP por
dentro (descobre e chama as tools por HTTP) e servidor A2A v1.0 por fora
(porta 7300, endpoint JSON-RPC `/a2a` e Agent Card em
`/.well-known/agent-card.json`). Sem LLM no caminho de execução: o pedido tem
formato fixo e a decisão é por regra.

Estrutura:

```
servidor-mcp/   servidor MCP (Node 20+, ESM, SDK @modelcontextprotocol/server 2.6.0)
agente/         agente A2A (Node 20+, ESM, HTTP puro; sem SDK de LLM)
dados/          salas, reservas e politica (somente leitura, nao alterados)
validador/      validador do starter (nao alterado)
exemplos/       contratos wire de referencia (nao alterados)
```

## Como rodar

Requisitos: Node.js 20+ (testado em 22), Python 3.10+ para o validador.

A partir de um clone limpo, em dois terminais:

```bash
# terminal 1 — servidor MCP
cd servidor-mcp
npm ci
export REQUEST_STATE_SECRET=$(python3 -c "import secrets; print(secrets.token_hex(32))")
npm start
# [mcp] servidor MCP em http://localhost:7301/mcp (politica 2026-11-01)
```

```bash
# terminal 2 — agente (so depois de o MCP estar no ar; ele descobre as tools
# e le a politica no inicio e sai com erro se o MCP nao responder)
cd agente
npm start
# [agente] ferramentas discoveradas: listar_salas, consultar_disponibilidade, reservar_sala; politica 2026-11-01
# (o agente faz tools/list e le a politica na subida; sai com erro se o MCP nao responder)
# [agente] A2A em http://localhost:7300/a2a (card em /.well-known/agent-card.json)
```

```bash
# terminal 3 — validador (sempre com os dois processos recem-iniciados:
# as reservas criadas por uma execucao mudam o resultado da seguinte)
python3 validador/validar.py --agente http://localhost:7300 --mcp http://localhost:7301
```

O validador imprime na primeira linha o trace-id da execução; o mesmo valor
aparece no stderr do servidor MCP (`[mcp] tools/call id=... traceparent=00-...`),
prova da propagação do `traceparent` do cliente A2A até o `_meta` do MCP.

## Onde a ponte acontece

A ponte é o ponto em que o `input_required` do MCP vira `TASK_STATE_INPUT_REQUIRED`
e o ponto em que o `requestState` volta para o servidor, em `agente/src/server.js`:

1. **Pausa** — em `concluirChamada()`: quando o resultado do `tools/call` em
   `reservar_sala` vem com `resultType: "input_required"`, o agente extrai a
   elicitation (`inputRequests[chave].params.requestedSchema.properties.sala.enum`),
   guarda `{ chave, requestState, alternativas }` na Task (`tarefa.mcp`) e define o estado
   `TASK_STATE_INPUT_REQUIRED` com a mensagem `alternativas: <ids separados por
   vírgula e espaço>`, na ordem do enum. O `requestState` nunca sai da Task: a
   função `publica()` monta a Task para o wire apenas com
   `id/contextId/status/history/artifacts`.
2. **Retomada** — em `processarContinuacao()` e `processarRecusa()`: o
   `SendMessage` de continuação (`escolha=<id>` ou `escolha=recusar`) reconstrói o
   pedido a partir do `requestState` guardado e repete o `tools/call` com **id
   JSON-RPC novo** (`agente/src/mcp.js`, `randomUUID()` por chamada), levando
   `inputResponses` com a mesma chave do `inputRequests` original e o
   `requestState` ecoado sem modificação.

No servidor (`servidor-mcp/src/server.js`), o lado MCP do ciclo: no `tools/call`
de conflito, `reservar_sala` sela o pedido com `codec.mint(...)` e devolve
`inputRequired({ requestState, inputRequests })`; na rodada de retry,
`ctx.mcpReq.requestState()` entrega o payload já verificado e a reserva é
reconstruída **a partir dos valores selados** (argumentos reenviados pelo
cliente não vencem). Nenhuma sessão: tudo viaja no `requestState`.

## Decisões técnicas

- **`requestState`**: protegido por HMAC-SHA256 com o codec do SDK
  (`createRequestStateCodec`, assinatura `v1.<payload>.<mac>` — assinado, não
  cifrado; o conteúdo pode ser lido, não adulterado). A chave vem de
  `REQUEST_STATE_SECRET` (nunca hardcoded, no mínimo 32 bytes de
  aleatoriedade — gere com `python3 -c "import secrets; print(secrets.token_hex(32))"`
  e exporte; sem a variável, ou com menos de 32 bytes, o servidor falha na
  subida com exit 1). Expiração de **15 minutos** (`ttlSeconds: 900`).
  Verificação falha fechada: `codec.verify` roda no hook
  `requestState.verify` do servidor antes do handler; estado adulterado ou
  expirado responde `-32602` ("Invalid or expired requestState").
- **Estado das Tasks**: em memória no processo do agente (`Map` de
  `task-id → Task`), com o `requestState` pendente ligado à Task individual —
  duas Tasks pausadas ao mesmo tempo retomicam cada uma com o seu próprio estado.
  Sem persistência em disco, como o enunciado permite; o estado MRTR do MCP,
  por contraste, sobrevive a restart porque viaja assinado no cliente.
- **Regras de negócio só no MCP**: conflito, janela, duração e alternativas são
  do servidor (`servidor-mcp/src/dominio.js`). O agente traduz protocolo:
  interpreta o pedido fixo, propaga `traceparent` do header A2A para o `_meta`
  MCP, trata `isError` como `TASK_STATE_FAILED` com a mensagem exata da tool e
  nunca abre nem interpreta o `requestState` (opaco: guardar, ecoar).
- **Descoberta em runtime**: o agente faz `tools/list` e lê `politica://uso`
  (extração da versão `2026-11-01` para o artifact) na subida — nenhuma lista
  fixa de tools no código do agente.
- **Capability de elicitation**: cada request do agente declara
  `{"elicitation":{"form":{}}}` em `_meta`; a exigência da capability no
  conflito é imposta pelo SDK (`MissingRequiredClientCapabilityError` →
  `-32021` + HTTP 400 com `data.requiredCapabilities`).
- **Logs**: o servidor MCP registra no stderr método, id e `traceparent` de
  cada request recebido; o agente registra a descoberta no stderr.
- **Versões travadas**: `servidor-mcp/package.json` fixa
  `@modelcontextprotocol/server@2.6.0`, `@modelcontextprotocol/node@2.1.3` e
  `zod@4.6.7` (revisão de protocolo 2026-07-28). O agente não tem dependências.

## Saída do validador

Última execução com os dois processos recém-iniciados (36/36, código de saída 0):

```
trace-id desta execucao: 542c0f176b5b135d853ca02836ca6551
procure esse valor no stderr do servidor MCP para conferir a propagacao do traceparent.

PASS 01 tools/list traz as tres tools
PASS 02 toda tool tem inputSchema de objeto
PASS 03 listar_salas devolve structuredContent e o mesmo JSON em texto
PASS 04 _meta sem protocolVersion devolve -32602 e HTTP 400
PASS 05 _meta sem clientCapabilities devolve -32602 e HTTP 400
PASS 06 tool inexistente e recusada, por -32602 ou por isError
PASS 07 resources/read de politica://uso devolve a politica
PASS 08 resources/read de URI inexistente devolve -32602
PASS 09 sala inexistente devolve isError com a mensagem exata
PASS 10 fora da janela devolve isError com a mensagem exata
PASS 11 duracao acima de 2h devolve isError com a mensagem exata
PASS 12 intervalo invertido devolve isError com a mensagem exata
PASS 13 conflito devolve input_required com inputRequests e requestState
PASS 14 a elicitation e form mode e oferece as alternativas na ordem certa
PASS 15 conflito sem a capability elicitation devolve -32021 e HTTP 400
PASS 16 retry com inputResponses e requestState conclui a reserva
PASS 17 requestState adulterado e rejeitado com -32602
PASS 18 argumentos adulterados no retry nao tomam efeito
PASS 19 recusa conclui sem reservar e sem isError
PASS 20 conflito sem alternativa possivel devolve isError com a mensagem exata

PASS 21 agent card responde 200 no well-known com JSON
PASS 22 o card declara a interface JSON-RPC com url e versao 1.0
PASS 23 o card declara a skill reservar-sala
PASS 24 SendMessage com sala livre conclui a Task
PASS 25 o artifact chama reserva e traz a versao da politica
PASS 26 GetTask devolve id, contextId e estado corrente
PASS 27 SendMessage com sala ocupada pausa a Task
PASS 28 a Task pausada lista as alternativas na ordem certa
PASS 29 escolha fora do enum mantem a Task pausada
PASS 30 a continuacao conclui a Task na sala escolhida
PASS 31 SendMessage em Task terminal e recusado
PASS 32 a recusa termina a Task em CANCELED
PASS 33 duas Tasks pausadas ao mesmo tempo concluem cada uma com a sua reserva
PASS 34 nenhuma resposta A2A carrega o requestState
PASS 35 sala inexistente termina a Task em FAILED com a mensagem da tool
PASS 36 o agente e deterministico: o mesmo pedido produz a mesma pausa

resumo: 36 passaram, 0 falharam, de 36 verificacoes
```
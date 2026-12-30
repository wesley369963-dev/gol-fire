// Gol fire — notificação 🔥 ao vivo (critério novo a partir de 2026-12-27).
//
// Critério 🔥 2 A 0 CEDO, JOGO ABERTO:
// - placar 2-0 ou 0-2 alcançado até o minuto 35 inclusive;
// - média histórica de gols dos dois times >= 3,5, igual ao levantamento
//   de 2026-12-27: para cada time, média do total de gols (dos dois lados)
//   nos seus últimos 10 jogos encerrados sem amistosos antes do apito
//   (sem recorte de mando; time com menos de 10 jogos entra com o que tem),
//   e depois a média entre os dois times (avgTotal10);
// - acerto = sair mais 1 gol depois da entrada; erro = terminar 2-0/0-2.
//
// A notificação 📝 pré-live foi apagada a pedido do Wesley em 2026-12-27,
// junto com o critério antigo do 🔥 (gol cedo, placar raro). A amostra do
// 🔥 foi zerada para o novo critério (versaoAmostra): registros antigos não
// são contados na nova amostra.
//
// Notificação 📈 PISO ALTO (a partir de 2026-12-30, a pedido do Wesley,
// sem mexer no 🔥): jogo pré-jogo das competições que o app analisa cujo
// piso do intervalo de gols esperados (limite inferior do intervalo de
// 95% que o app mostra) é >= 2,2. Acerto = pelo menos 1 gol; erro = 0-0.
// Aviso (decisão de 2026-12-30, substitui o aviso ~6h antes): LISTA DO
// DIA — todo dia à 00:00 (America/Bahia) o checador avalia os jogos
// pré-jogo das competições do app que começam nas próximas 24h e manda
// UMA lista no Telegram, ordenada por horário (dia vazio também avisa).
// A avaliação roda em lotes nas checagens de 2 min (orçamento de
// subrequisições), então a lista sai minutos depois da meia-noite,
// quando o último candidato é avaliado. Se o worker estiver fora do ar
// à meia-noite, a lista do dia é montada assim que ele voltar, cobrindo
// as próximas 24h a partir daí; jogo já começado nunca entra. A amostra
// é a mesma da versão 6h (continuidade, sem zerar).
// Levantamento de 2026-12-29 (motor completo do app, point-in-time):
// 97,3% (1.134/1.166, ~14,2/dia), base 95,4%.
// Fidelidade: o worker replica a amostra do app (últimos 10 casa/fora na
// mesma competição, mínimo 5, fallback rotulado só copa/continental) e a
// fórmula do intervalo, mas usa lambdas de médias simples — sem ensemble,
// ajuste de sorte (xG/PDO), força de adversário nem forma recente, que não
// cabem no orçamento de subrequisições. Medido em 2026-12-30 contra o
// motor do app em 73 jogos avaliáveis (28/12-02/01, mesma amostra):
// viés do piso +0,01, erro absoluto médio 0,16, concordância no corte
// 2,2 de 93,2% (4 falsos positivos, 1 falso negativo).

const FSIGN_PADRAO = 'SW9D1eZo';
const BASES_FEED = [
  'https://global.flashscore.ninja/2/x/feed/',
  'https://2.flashscore.ninja/2/x/feed/',
  'https://d.flashscore.com/x/feed/',
];
const MAX_SUBREQUISICOES = 40; // plano gratuito permite 50/execução
const MAX_HISTORICOS_POR_EXECUCAO = 28;
const RESERVA_TELEGRAM = 1;
const CHAVE_ESTADO = 'estado';
const VERSAO_AMOSTRA = 'fogo-2a0-ate35-media35-v1-2026-12-27';
const VERSAO_DEDUPE = 'dedupe-evento-v1-2026-12-21';
const MINUTO_MAXIMO_ENTRADA = 35;
const TAMANHO_HISTORICO = 10;
const MEDIA_MINIMA = 3.5;
const VERSAO_GRAFICO = 'grafico-piso22-lista24h-v2-2026-12-30';
const PISO_MINIMO_GRAFICO = 2.2;
const JANELA_GRAFICO_MS = 24 * 60 * 60 * 1000; // lista do dia: próximas 24h
const MAX_GRAFICO_POR_EXECUCAO = 14; // lote da lista do dia por checagem

export default {
  async scheduled(evento, env, ctx) {
    ctx.waitUntil(executarChecagem(env).catch((e) => console.log('erro na checagem', e)));
  },
  async fetch(requisicao, env) {
    const url = new URL(requisicao.url);
    if (env.CHAVE_TESTE && url.searchParams.get('chave') !== env.CHAVE_TESTE) {
      return texto('Não autorizado.', 401);
    }
    try {
      if (url.pathname === '/teste') return await rotaTeste(env);
      if (url.pathname === '/status') return await rotaStatus(env);
      if (url.pathname === '/rodar') return json(await executarChecagem(env));
      if (url.pathname === '/debug') return await rotaDebug(env);
      return texto(
        'Gol fire — checador das notificações 🔥 e 📈\n' +
        '🔥 placar 2 a 0 ou 0 a 2 até o minuto 35, com média histórica de ' +
        'gols dos dois times >= 3,5 (últimos 10 jogos de cada um).\n' +
        '📈 piso do intervalo de gols esperados >= 2,2, lista do dia ' +
        'à 00:00 com os jogos das próximas 24h; acerto = pelo menos 1 gol.\n' +
        'Rotas: /teste, /status, /rodar, /debug.'
      );
    } catch (e) {
      return texto('Erro: ' + (e && e.message ? e.message : String(e)), 500);
    }
  },
};

function texto(corpo, status = 200) {
  return new Response(corpo, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
function json(objeto) {
  return new Response(JSON.stringify(objeto, null, 2), {
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
function agoraISO() {
  const d = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return d.toISOString().replace('Z', '-03:00').replace(/\.\d{3}/, '');
}
function formatarMedia(n) {
  return n === null || n === undefined ? '?' : Number(n).toFixed(2).replace('.', ',');
}

function estadoZerado(preservado = {}) {
  return {
    versaoAmostra: VERSAO_AMOSTRA,
    registros: [],
    avaliacoes: [], // candidatos avaliados (entrou/fora), p/ auditoria
    versaoGrafico: VERSAO_GRAFICO,
    registrosGrafico: [], // amostra 📈, separada do 🔥
    avaliacoesGrafico: [],
    avaliadosGrafico: {}, // eventId -> epoch do apito (já avaliado, não repetir)
    listaGraficoPendente: preservado.listaGraficoPendente || null, // lista em montagem
    ultimaListaGrafico: preservado.ultimaListaGrafico || null, // { dia, enviadaEm, ... }
    aguardandoConfirmacao: {}, // 2-0/0-2 visto 1x, esperando confirmar na próxima checagem
    avaliados: {}, // eventId -> true (já avaliado, não repetir)
    versaoDedupe: VERSAO_DEDUPE,
    cacheTimes: preservado.cacheTimes || {}, // resultados recentes por time (pr_1)
    chatId: preservado.chatId || null,
    baseFeedOk: preservado.baseFeedOk || null,
    falhasSeguidas: 0,
    ultimoAvisoFalha: 0,
    ultimaVerificacao: null,
    ultimaExecucao: null,
  };
}

// Dedupe por evento: o critério conta um jogo uma única vez. Mantém o
// primeiro registro de cada eventId e descarta repetições posteriores.
// Roda em toda leitura (idempotente), então nem uma gravação concorrente
// que ressuscite uma duplicidade volta a inflar a amostra no /status.
function deduplicarPorEvento(registros) {
  const vistos = new Set();
  return (Array.isArray(registros) ? registros : []).filter((r) => {
    if (!r || !r.eventId) return true;
    if (vistos.has(r.eventId)) return false;
    vistos.add(r.eventId);
    return true;
  });
}

function normalizarDedupe(estado) {
  estado.registros = Array.isArray(estado.registros) ? estado.registros : [];
  estado.avaliados = estado.avaliados || {};
  const antes = estado.registros.length;
  estado.registros = deduplicarPorEvento(estado.registros);
  const removidos = antes - estado.registros.length;
  // Quem já entrou na amostra nunca é reavaliado/renotificado.
  for (const r of estado.registros) {
    if (r.eventId) estado.avaliados[r.eventId] = true;
  }
  if (removidos > 0 || estado.versaoDedupe !== VERSAO_DEDUPE) {
    estado._migrouDedupe = true;
    estado.versaoDedupe = VERSAO_DEDUPE;
  }
  estado._duplicadosRemovidos = removidos;
  // 📈: mesma rede de dedupe e re-semeadura dos avaliados.
  estado.registrosGrafico = deduplicarPorEvento(estado.registrosGrafico || []);
  estado.avaliacoesGrafico = Array.isArray(estado.avaliacoesGrafico) ? estado.avaliacoesGrafico : [];
  estado.avaliadosGrafico = estado.avaliadosGrafico || {};
  estado.listaGraficoPendente = estado.listaGraficoPendente || null;
  estado.ultimaListaGrafico = estado.ultimaListaGrafico || null;
  for (const r of estado.registrosGrafico) {
    if (r.eventId && !(r.eventId in estado.avaliadosGrafico)) {
      estado.avaliadosGrafico[r.eventId] = r.inicio || 0;
    }
  }
  if (estado.versaoGrafico !== VERSAO_GRAFICO) {
    estado.versaoGrafico = VERSAO_GRAFICO;
    estado._migrouGrafico = true;
  }
  return estado;
}

async function carregarEstado(env) {
  let salvo = null;
  if (env.ESTADO) {
    try { salvo = await env.ESTADO.get(CHAVE_ESTADO, 'json'); } catch (e) { /* segue zerado */ }
  }
  if (!salvo || salvo.versaoAmostra !== VERSAO_AMOSTRA) {
    // Primeira execução desta versão: apaga as amostras antigas (🔥 antigo
    // e 📝), preservando só chat do Telegram, base do feed e cache de times.
    const estado = estadoZerado(salvo || {});
    estado._resetouAmostra = true;
    return normalizarDedupe(estado);
  }
  const estado = salvo;
  estado.registros = Array.isArray(estado.registros) ? estado.registros : [];
  estado.avaliacoes = Array.isArray(estado.avaliacoes) ? estado.avaliacoes : [];
  estado.aguardandoConfirmacao = estado.aguardandoConfirmacao || {};
  estado.avaliados = estado.avaliados || {};
  estado.cacheTimes = estado.cacheTimes || {};
  estado.chatId = estado.chatId || null;
  estado.baseFeedOk = estado.baseFeedOk || null;
  estado.falhasSeguidas = estado.falhasSeguidas || 0;
  estado.ultimoAvisoFalha = estado.ultimoAvisoFalha || 0;
  return normalizarDedupe(estado);
}

async function salvarEstado(env, estado) {
  if (!env.ESTADO) return;
  const copia = { ...estado };
  delete copia._resetouAmostra;
  delete copia._migrouDedupe;
  delete copia._duplicadosRemovidos;
  delete copia._migrouGrafico;
  await env.ESTADO.put(CHAVE_ESTADO, JSON.stringify(copia));
}

// Claim por critério+evento em chave KV separada, reivindicado ANTES de
// enviar/contar e compartilhado entre cron e /rodar manual: uma execução
// concorrente com estado velho (o estado é um blob único lido/reescrito
// inteiro) encontra o claim e não manda nem conta de novo. O KV não tem
// compare-and-swap, então o claim estreita a corrida; a rede final da
// contagem é o dedupe por eventId na leitura (normalizarDedupe).
function chaveClaim(criterio, eventId) {
  return `claim:${criterio}:${eventId}`;
}
async function reivindicarNotificacao(env, criterio, eventId) {
  if (!env.ESTADO || !eventId) return true;
  try {
    const existente = await env.ESTADO.get(chaveClaim(criterio, eventId));
    if (existente) return false;
    await env.ESTADO.put(
      chaveClaim(criterio, eventId),
      JSON.stringify({ criterio, eventId, quando: agoraISO() })
    );
    return true;
  } catch (e) {
    return true; // KV falhou: as guardas no estado ainda valem nesta execução
  }
}
async function liberarClaim(env, criterio, eventId) {
  if (!env.ESTADO || !eventId || !env.ESTADO.delete) return;
  try { await env.ESTADO.delete(chaveClaim(criterio, eventId)); } catch (e) { /* segue */ }
}

async function telegram(env, metodo, corpo) {
  const resposta = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${metodo}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(corpo || {}),
  });
  const dados = await resposta.json().catch(() => null);
  if (!dados || !dados.ok) {
    throw new Error('Telegram ' + metodo + ' falhou: ' + JSON.stringify(dados));
  }
  return dados.result;
}

async function garantirChatId(env, estado, contador) {
  if (estado.chatId || !env.TELEGRAM_BOT_TOKEN) return estado.chatId;
  contador.n++;
  const updates = await telegram(env, 'getUpdates', {});
  let achado = null;
  for (const u of updates || []) {
    const msg = u.message || u.edited_message;
    if (msg && msg.chat && msg.chat.type === 'private') achado = msg.chat.id;
  }
  if (achado) estado.chatId = achado;
  return estado.chatId;
}

async function enviarTelegram(env, estado, mensagem, contador) {
  if (!env.TELEGRAM_BOT_TOKEN) return false;
  await garantirChatId(env, estado, contador);
  if (!estado.chatId) return false;
  contador.n++;
  await telegram(env, 'sendMessage', {
    chat_id: estado.chatId,
    text: mensagem,
    disable_web_page_preview: true,
  });
  return true;
}

function parseFeed(textoFeed) {
  const blocos = [];
  for (const parte of String(textoFeed).split('~')) {
    if (!parte) continue;
    const bloco = {};
    for (const campo of parte.split('¬')) {
      const i = campo.indexOf('÷');
      if (i <= 0) continue;
      bloco[campo.slice(0, i)] = campo.slice(i + 1);
    }
    if (Object.keys(bloco).length) blocos.push(bloco);
  }
  return blocos;
}

async function buscarFeed(env, estado, nomeFeed, contador, limite = MAX_SUBREQUISICOES) {
  const bases = estado.baseFeedOk
    ? [estado.baseFeedOk, ...BASES_FEED.filter((b) => b !== estado.baseFeedOk)]
    : BASES_FEED;
  let ultimoErro = null;
  for (const base of bases) {
    if (contador.n >= limite) break;
    contador.n++;
    try {
      const resposta = await fetch(base + nomeFeed, {
        headers: {
          'x-fsign': env.FSIGN || FSIGN_PADRAO,
          'Referer': 'https://www.flashscore.com/',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        },
      });
      if (!resposta.ok) { ultimoErro = new Error('HTTP ' + resposta.status); continue; }
      const corpo = await resposta.text();
      if (!corpo || corpo.length < 10) { ultimoErro = new Error('resposta vazia'); continue; }
      estado.baseFeedOk = base;
      return corpo;
    } catch (e) {
      ultimoErro = e;
    }
  }
  throw ultimoErro || new Error('feed indisponível: ' + nomeFeed);
}

function inteiro(valor) {
  if (valor === undefined || valor === null || valor === '') return null;
  const n = parseInt(String(valor), 10);
  return Number.isNaN(n) ? null : n;
}

function derivarMinuto(status, minutoBruto, periodo, inicioEpoch) {
  if (minutoBruto !== null && minutoBruto >= 0 && minutoBruto <= 130) {
    return { minuto: minutoBruto, fonte: 'BA' };
  }
  if (status !== 2 || !inicioEpoch) return { minuto: null, fonte: null };
  const decorrido = Math.floor((Date.now() / 1000 - inicioEpoch) / 60);
  if (decorrido < 0 || decorrido > 180) return { minuto: null, fonte: null };
  const p = String(periodo || '').toLowerCase();
  if (/half|intervalo|ht/.test(p) && !/1st|2nd|first|second/.test(p)) {
    return { minuto: 45, fonte: 'estimado-inicio' };
  }
  if (/2nd|second|2º|2o/.test(p)) {
    return { minuto: Math.min(90, Math.max(46, decorrido - 15)), fonte: 'estimado-inicio' };
  }
  if (/1st|first|1º|1o/.test(p) || decorrido <= 55) {
    return { minuto: Math.min(48, Math.max(1, decorrido)), fonte: 'estimado-inicio' };
  }
  return { minuto: Math.min(90, Math.max(46, decorrido - 15)), fonte: 'estimado-inicio' };
}

async function listarJogos(env, estado, contador) {
  const jogosPorId = new Map();
  let algumSucesso = false;
  // Ontem, hoje e amanhã (a lista 📈 cobre as próximas 24h);
  // o feed mais recente vence em duplicidade.
  for (const dia of [-1, 0, 1]) {
    try {
      const corpo = await buscarFeed(env, estado, `f_1_${dia}_-3_en_1`, contador);
      algumSucesso = true;
      let competicao = '';
      for (const bloco of parseFeed(corpo)) {
        if (bloco.ZA) competicao = bloco.ZA;
        if (!bloco.AA) continue;
        const status = inteiro(bloco.AB);
        const minutoBruto = bloco.BA ? inteiro(bloco.BA) : null;
        const inicio = inteiro(bloco.AD);
        const { minuto, fonte } = derivarMinuto(status, minutoBruto, bloco.BC || '', inicio);
        jogosPorId.set(bloco.AA, {
          eventId: bloco.AA,
          competicao: competicao || bloco.AC || '',
          casa: bloco.AE || '',
          visitante: bloco.AF || '',
          casaId: bloco.PX || '',
          visitanteId: bloco.PY || '',
          golsCasa: inteiro(bloco.AG) ?? 0,
          golsVisitante: inteiro(bloco.AH) ?? 0,
          status, // 1 não começou, 2 ao vivo, 3 encerrado
          minuto,
          minutoFonte: fonte,
          periodo: bloco.BC || '',
          inicio,
          diaFeed: dia,
          bruto: {
            AB: bloco.AB ?? null, BA: bloco.BA ?? null, BC: bloco.BC ?? null,
            AD: bloco.AD ?? null, AG: bloco.AG ?? null, AH: bloco.AH ?? null,
            AO: bloco.AO ?? null,
          },
        });
      }
    } catch (e) {
      console.log('falha no feed do dia', dia, e && e.message);
    }
  }
  if (!algumSucesso) throw new Error('não consegui ler a lista de jogos do Flashscore');
  return [...jogosPorId.values()];
}

function categoriaDoJogo(jogo) {
  const texto = `${jogo.competicao} ${jogo.casa} ${jogo.visitante}`;
  if (/\bwomen\b|\bfeminino\b|\bfeminina\b/i.test(texto) || /\sW$/.test(jogo.casa) || /\sW$/.test(jogo.visitante)) {
    return 'feminino';
  }
  if (/\bu-?(15|16|17|18|19|20|21|23)\b|\byouth\b|\bjunior\b|primavera/i.test(texto)) {
    return 'junior';
  }
  return 'masculino adulto';
}

// Histórico por time (pr_1): resultados recentes daquele time, o mesmo
// feed que o app usa. O df_hh (confronto) não traz os últimos jogos dos
// times neste formato — foi o que zerou as amostras na v1/v2 de 2026-12-20.
async function buscarResultadosTime(env, estado, timeId, contador, limite) {
  if (!timeId) return [];
  const cache = estado.cacheTimes[timeId];
  if (cache && Date.now() - cache.ts < 6 * 60 * 60 * 1000) return cache.jogos;
  const corpo = await buscarFeed(env, estado, `pr_1_0_${timeId}_0_1_en_1`, contador, limite);
  const encerrados = [];
  const vistos = new Set();
  let competicao = '';
  for (const bloco of parseFeed(corpo)) {
    if (bloco.ZA) { competicao = bloco.ZA; continue; }
    if (!bloco.AA || vistos.has(bloco.AA)) continue;
    vistos.add(bloco.AA);
    if (inteiro(bloco.AB) !== 3) continue; // só encerrados
    if (/friendly/i.test(competicao)) continue;
    const gc = inteiro(bloco.AG);
    const gv = inteiro(bloco.AH);
    if (gc === null || gv === null) continue;
    encerrados.push({
      eventId: bloco.AA,
      competicao,
      casa: bloco.AE || '',
      visitante: bloco.AF || '',
      casaId: bloco.PX || '',
      visitanteId: bloco.PY || '',
      golsCasa: gc,
      golsVisitante: gv,
      inicio: inteiro(bloco.AD) || 0,
    });
  }
  encerrados.sort((a, b) => b.inicio - a.inicio); // mais recentes primeiro
  const jogos = encerrados.slice(0, 30);
  estado.cacheTimes[timeId] = { ts: Date.now(), jogos };
  return jogos;
}

// Média histórica igual à do levantamento (avgTotal10): para cada time,
// média do total de gols (dos dois lados) nos seus últimos 10 jogos
// encerrados sem amistosos antes do apito, sem recorte de mando; depois a
// média entre os dois times. Time com menos de 10 jogos entra com o que
// tem; sem nenhum jogo no histórico, a média não existe e não entra.
async function avaliarMediaHistorica(env, estado, jogo, contador, limite) {
  const resultadosCasa = await buscarResultadosTime(env, estado, jogo.casaId, contador, limite);
  const resultadosVisitante = await buscarResultadosTime(env, estado, jogo.visitanteId, contador, limite);
  const ultimos10 = (resultados) => resultados
    .filter((j) => j.eventId !== jogo.eventId)
    .slice(0, TAMANHO_HISTORICO);
  const amostraCasa = ultimos10(resultadosCasa);
  const amostraVisitante = ultimos10(resultadosVisitante);
  const mediaTotal = (amostra) => amostra.length
    ? amostra.reduce((soma, j) => soma + j.golsCasa + j.golsVisitante, 0) / amostra.length
    : null;
  const mediaCasa = mediaTotal(amostraCasa);
  const mediaVisitante = mediaTotal(amostraVisitante);
  const mediaHistorica = mediaCasa !== null && mediaVisitante !== null
    ? (mediaCasa + mediaVisitante) / 2
    : null;
  return {
    mediaCasa,
    mediaVisitante,
    mediaHistorica,
    jogosHistoricoCasa: amostraCasa.length,
    jogosHistoricoVisitante: amostraVisitante.length,
    totaisCasa: amostraCasa.map((j) => j.golsCasa + j.golsVisitante),
    totaisVisitante: amostraVisitante.map((j) => j.golsCasa + j.golsVisitante),
    historicoLido: resultadosCasa.length + resultadosVisitante.length,
    entrou: mediaHistorica !== null && mediaHistorica >= MEDIA_MINIMA,
  };
}

// ---- 📈 piso do intervalo de gols esperados >= 2,2 ----
// Competições cobertas = as mesmas do app: ligas seniores da lista +
// feminino/base dinâmico (sem amistosos). Amostra igual à do app:
// últimos 10 em casa (mandante) / fora (visitante) na mesma competição,
// mínimo 5; fallback rotulado só copa/continental, completando até 10
// com outras competições da mesma categoria. Lambdas de médias simples
// e a mesma fórmula de intervalo do app (ver cabeçalho p/ fidelidade).
const LIGAS_APP = [
  { slug: 'uefa.champions', copa: true, teste: (c, b) => c === 'EUROPE' && b === 'Champions League' },
  { slug: 'uefa.europa', copa: true, teste: (c, b) => c === 'EUROPE' && b === 'Europa League' },
  { slug: 'uefa.europa.conf', copa: true, teste: (c, b) => c === 'EUROPE' && b === 'Conference League' },
  { slug: 'conmebol.libertadores', copa: true, teste: (c, b) => c === 'SOUTH AMERICA' && b === 'Copa Libertadores' },
  { slug: 'conmebol.sudamericana', copa: true, teste: (c, b) => c === 'SOUTH AMERICA' && b === 'Copa Sudamericana' },
  { slug: 'bra.1', teste: (c, b) => c === 'BRAZIL' && (b === 'Serie A' || b.startsWith('Serie A ')) },
  { slug: 'bra.2', teste: (c, b) => c === 'BRAZIL' && b === 'Serie B' },
  { slug: 'eng.1', teste: (c, b) => c === 'ENGLAND' && b === 'Premier League' },
  { slug: 'esp.1', teste: (c, b) => c === 'SPAIN' && b === 'LaLiga' },
  { slug: 'ita.1', teste: (c, b) => c === 'ITALY' && b === 'Serie A' },
  { slug: 'ger.1', teste: (c, b) => c === 'GERMANY' && b === 'Bundesliga' },
  { slug: 'fra.1', teste: (c, b) => c === 'FRANCE' && b === 'Ligue 1' },
  { slug: 'por.1', teste: (c, b) => c === 'PORTUGAL' && b === 'Liga Portugal' },
  { slug: 'por.2', teste: (c, b) => c === 'PORTUGAL' && b === 'Liga Portugal 2' },
  { slug: 'ksa.1', teste: (c, b) => c === 'SAUDI ARABIA' && b === 'Saudi Pro League' },
  { slug: 'ksa.2', teste: (c, b) => c === 'SAUDI ARABIA' && b === 'Division 1' },
  { slug: 'den.1', teste: (c, b) => c === 'DENMARK' && b === 'Superliga' },
];
const RE_FEMININO = /women|femin|femen|frauen|dames|vrouwen|kvinner|naisten|kobiet|ženy|femei|mulheres/i;
const RE_FEMININO_NOMES = /^(WSL|NWSL|Damallsvenskan|Toppserien|Liga F|Frauen-Bundesliga|Eredivisie Vrouwen)$/i;
const RE_BASE = /u1[5-9]|u2[0-3]|youth|junior|juvenil|primavera|copinha|sub-?\d|under-?\d|gambardella|revela[cç][aã]o/i;
const RE_BASE_NOMES = /^(Premier League 2|Professional Development League|Torneo Proyeccion|Torneo Proyección)$/i;
const RE_COPA = /cup|copa|coppa|coupe|pokal|beker|taça|taca|champions league|libertadores|sudamericana|europa league|conference league|world cup|european championship|\beuro\b|youth league|copinha|supercop|super cup|nations league/i;
const RE_EXCLUIDO_SENIOR = /women|femin|femen|u1[5-9]|u2[0-3]|youth|reserve|junior/i;

function dividirCompeticao(za) {
  const i = String(za || '').indexOf(': ');
  const pais = i >= 0 ? za.slice(0, i) : '';
  let nome = i >= 0 ? za.slice(i + 2) : String(za || '');
  const traco = nome.indexOf(' - ');
  if (traco >= 0) nome = nome.slice(0, traco);
  return [pais, nome.trim()];
}
function categoriaCompeticao(competicao, casa, visitante) {
  const [, base] = dividirCompeticao(competicao);
  if (RE_FEMININO.test(base) || RE_FEMININO_NOMES.test(base)) return 'feminino';
  if (RE_BASE.test(base) || RE_BASE_NOMES.test(base)) return 'junior';
  if (/\bWomen\b|\(W\)|\sW$/.test(casa || '') && /\bWomen\b|\(W\)|\sW$/.test(visitante || '')) return 'feminino';
  if (/\bU1[5-9]\b|\bU2[0-3]\b/.test(casa || '') && /\bU1[5-9]\b|\bU2[0-3]\b/.test(visitante || '')) return 'junior';
  return 'senior';
}
// Liga coberta do jogo, ou null. Espelha leagueForMatch do app.
function ligaDoJogo(jogo) {
  if (/friendly|amistoso/i.test(jogo.competicao)) return null;
  const categoria = categoriaCompeticao(jogo.competicao, jogo.casa, jogo.visitante);
  const [pais, base] = dividirCompeticao(jogo.competicao);
  if (categoria !== 'senior') {
    return {
      slug: `wj:${categoria}:${pais}:${base}`, categoria,
      copa: RE_COPA.test(base),
      teste: (c, b) => c === pais && b === base,
    };
  }
  const liga = LIGAS_APP.find((l) => l.teste(pais, base));
  return liga ? { ...liga, categoria: 'senior' } : null;
}
function jogoNaLiga(resultado, liga) {
  if (liga.categoria === 'senior' && RE_EXCLUIDO_SENIOR.test(resultado.competicao)) return false;
  const [pais, base] = dividirCompeticao(resultado.competicao);
  return liga.teste(pais, base);
}
function poolPermitido(resultado, categoria) {
  if (/friendly|amistoso/i.test(resultado.competicao)) return false;
  if (categoriaCompeticao(resultado.competicao, resultado.casa, resultado.visitante) !== categoria) return false;
  if (categoria === 'senior' && /reserve/i.test(resultado.competicao)) return false;
  return true;
}
// Amostra de um lado: últimos 10 no mando certo dentro da competição;
// abaixo de 5 e copa/continental, completa até 10 (fallback rotulado).
function amostraGrafico(resultados, timeId, mando, liga, eventIdAtual) {
  const noMando = resultados.filter((j) =>
    j.eventId !== eventIdAtual &&
    (mando === 'casa' ? j.casaId === timeId : j.visitanteId === timeId));
  const daLiga = noMando.filter((j) => jogoNaLiga(j, liga)).slice(0, 10);
  if (daLiga.length >= 5 || !liga.copa) {
    return { jogos: daLiga, daLiga: daLiga.length, fallback: 0 };
  }
  const outros = noMando
    .filter((j) => !jogoNaLiga(j, liga) && poolPermitido(j, liga.categoria))
    .slice(0, 10 - daLiga.length);
  return { jogos: [...daLiga, ...outros], daLiga: daLiga.length, fallback: outros.length };
}
function estatisticasAmostra(jogos, timeId) {
  const marcados = [], sofridos = [], totais = [];
  for (const j of jogos) {
    const emCasa = j.casaId === timeId;
    const gf = emCasa ? j.golsCasa : j.golsVisitante;
    const ga = emCasa ? j.golsVisitante : j.golsCasa;
    marcados.push(gf); sofridos.push(ga); totais.push(gf + ga);
  }
  const media = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const mu = media(totais);
  const sdTotal = Math.round(Math.sqrt(totais.reduce((s, v) => s + (v - mu) ** 2, 0) / totais.length) * 100) / 100;
  return { n: jogos.length, mediaMarcados: media(marcados), mediaSofridos: media(sofridos), sdTotal };
}
const arred2 = (v) => Math.round(v * 100) / 100;
async function avaliarGrafico(env, estado, jogo, liga, contador, limite) {
  const resultadosCasa = await buscarResultadosTime(env, estado, jogo.casaId, contador, limite);
  const resultadosVisitante = await buscarResultadosTime(env, estado, jogo.visitanteId, contador, limite);
  const amostraCasa = amostraGrafico(resultadosCasa, jogo.casaId, 'casa', liga, jogo.eventId);
  const amostraVisitante = amostraGrafico(resultadosVisitante, jogo.visitanteId, 'fora', liga, jogo.eventId);
  const base = {
    amostraCasa: amostraCasa.jogos.length, amostraVisitante: amostraVisitante.jogos.length,
    amostraCasaLiga: amostraCasa.daLiga, amostraVisitanteLiga: amostraVisitante.daLiga,
    fallbackCasa: amostraCasa.fallback, fallbackVisitante: amostraVisitante.fallback,
    historicoLido: resultadosCasa.length + resultadosVisitante.length,
  };
  if (amostraCasa.jogos.length < 5 || amostraVisitante.jogos.length < 5) {
    return { ...base, avaliavel: false, entrou: false, piso: null, teto: null, mediaEsperada: null,
      confianca: null, motivo: 'amostra abaixo do mínimo de 5 por equipe' };
  }
  const A = estatisticasAmostra(amostraCasa.jogos, jogo.casaId);
  const B = estatisticasAmostra(amostraVisitante.jogos, jogo.visitanteId);
  const lambdaCasa = Math.max(0.05, arred2((A.mediaMarcados + B.mediaSofridos) / 2));
  const lambdaVisitante = Math.max(0.05, arred2((B.mediaMarcados + A.mediaSofridos) / 2));
  const mediaEsperada = arred2(lambdaCasa + lambdaVisitante);
  const erroPadrao = Math.sqrt(
    (A.sdTotal ** 2) / Math.max(1, A.n) + (B.sdTotal ** 2) / Math.max(1, B.n)
  ) / Math.SQRT2;
  const piso = arred2(Math.max(0, mediaEsperada - 1.96 * erroPadrao));
  const teto = arred2(mediaEsperada + 1.96 * erroPadrao);
  // Confiança aproximada: mesma base do app, sem cobertura xG/bootstrap/Brier.
  const sdMedio = (A.sdTotal + B.sdTotal) / 2;
  const confianca = Math.round(Math.max(5, Math.min(97,
    40 + Math.min(A.n, B.n) * 4 - Math.max(0, sdMedio - 1.2) * 12)));
  return { ...base, avaliavel: true, piso, teto, mediaEsperada, confianca,
    entrou: piso >= PISO_MINIMO_GRAFICO,
    motivo: piso >= PISO_MINIMO_GRAFICO ? null : 'piso abaixo de 2,2' };
}
function formatarHorario(epochSegundos) {
  const d = new Date(epochSegundos * 1000 - 3 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// Dia civil em America/Bahia (UTC-3, sem horário de verão atualmente).
function diaBahia(epochMs) {
  const d = new Date(epochMs - 3 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}
function formatarDiaCurto(dia) {
  const [, mes, d] = String(dia).split('-');
  return `${d}/${mes}`;
}
// Claim da lista do dia: uma única lista por dia, mesmo com cron de 2 min
// e /rodar manual. Claim velho (>30 min) sem lista registrada é tratado
// como tentativa que morreu no meio e pode ser reivindicado de novo.
async function reivindicarListaGrafico(env, dia) {
  if (!env.ESTADO) return true;
  const chave = `claim:grafico-lista:${dia}`;
  try {
    const existente = await env.ESTADO.get(chave);
    if (existente) {
      let quando = 0;
      try { quando = JSON.parse(existente).quandoMs || 0; } catch (e) { /* segue */ }
      if (Date.now() - quando < 30 * 60 * 1000) return false;
    }
    await env.ESTADO.put(chave, JSON.stringify({ dia, quandoMs: Date.now(), quando: agoraISO() }));
    return true;
  } catch (e) {
    return true; // KV falhou: as guardas no estado ainda valem nesta execução
  }
}
async function liberarClaimListaGrafico(env, dia) {
  if (!env.ESTADO || !env.ESTADO.delete) return;
  try { await env.ESTADO.delete(`claim:grafico-lista:${dia}`); } catch (e) { /* segue */ }
}
// Mensagens da lista do dia (quebra em partes sem perder jogos).
function montarMensagensListaGrafico(lista) {
  const cabecalho = `📈 LISTA DO DIA — ${formatarDiaCurto(lista.dia)} (piso ≥ 2,2)`;
  const rodape = 'Acerto = pelo menos 1 gol; erro = 0-0.';
  if (!lista.selecionados.length) {
    return [cabecalho + '\nNenhum jogo com piso ≥ 2,2 nas próximas 24h.'];
  }
  const linhas = lista.selecionados.map((r) =>
    `• ${formatarHorario(r.inicio)} — ${r.competicao}\n` +
    `  ${r.casa} x ${r.visitante} — gols esperados ` +
    `${formatarMedia(r.piso)}–${formatarMedia(r.teto)} (média ${formatarMedia(r.mediaEsperada)})`);
  const mensagens = [];
  let atual = `${cabecalho}\n${lista.selecionados.length} jogo(s) nas próximas 24h:`;
  for (const linha of linhas) {
    if ((atual + '\n' + linha).length > 3800) {
      mensagens.push(atual);
      atual = cabecalho + ' (continuação)';
    }
    atual += '\n' + linha;
  }
  atual += '\n' + rodape;
  mensagens.push(atual);
  return mensagens;
}

function ehCandidatoFogo(jogo) {
  return jogo.status === 2 &&
    ((jogo.golsCasa === 2 && jogo.golsVisitante === 0) ||
     (jogo.golsCasa === 0 && jogo.golsVisitante === 2)) &&
    jogo.minuto !== null && jogo.minuto <= MINUTO_MAXIMO_ENTRADA;
}

async function executarChecagem(env) {
  const estado = await carregarEstado(env);
  const contador = { n: 0 };
  const resumo = {
    versaoAmostra: VERSAO_AMOSTRA,
    resetouAmostra: Boolean(estado._resetouAmostra),
    duplicadosRemovidos: estado._duplicadosRemovidos || 0,
    jogosAoVivo: 0,
    candidatos: 0,
    aguardandoConfirmacao: 0,
    avaliadosAgora: 0,
    novosFogo: 0,
    candidatosGrafico: 0,
    avaliadosGraficoAgora: 0,
    novosGrafico: 0,
    listaGraficoDia: null,
    listaGraficoEnviada: false,
    listaGraficoTotal: null,
    avisosEnviados: 0,
  };
  const agora = Date.now();
  let jogos;
  try {
    jogos = await listarJogos(env, estado, contador);
    estado.falhasSeguidas = 0;
  } catch (e) {
    estado.falhasSeguidas = (estado.falhasSeguidas || 0) + 1;
    if (estado.falhasSeguidas >= 5 && agora - (estado.ultimoAvisoFalha || 0) > 6 * 60 * 60 * 1000) {
      try {
        const enviou = await enviarTelegram(
          env, estado,
          '⚠️ O checador 🔥 está sem conseguir ler os jogos ao vivo do Flashscore ' +
          `(${estado.falhasSeguidas} checagens seguidas falharam). As notificações podem estar paradas.`,
          contador
        );
        if (enviou) estado.ultimoAvisoFalha = agora;
      } catch (erroTelegram) { /* tenta de novo na próxima */ }
    }
    estado.ultimaVerificacao = agoraISO();
    await salvarEstado(env, estado);
    resumo.erro = String(e && e.message ? e.message : e);
    resumo.falhasSeguidas = estado.falhasSeguidas;
    return resumo;
  }

  const porId = new Map(jogos.map((j) => [j.eventId, j]));
  resumo.jogosAoVivo = jogos.filter((j) => j.status === 2).length;

  // Resolve registros pendentes da nova amostra.
  for (const r of estado.registros) {
    if (r.resultado !== 'pendente') continue;
    const jogo = porId.get(r.eventId);
    if (jogo) {
      const total = jogo.golsCasa + jogo.golsVisitante;
      const placar = `${jogo.golsCasa}-${jogo.golsVisitante}`;
      if (total > 2) {
        r.resultado = 'acerto'; // saiu mais 1 gol depois da entrada
        r.placarAtual = placar;
      } else if (total < 2) {
        r.resultado = 'anulado — gol anulado/oscilação';
        r.placarAtual = placar;
      } else if (jogo.status === 3) {
        r.resultado = 'erro'; // terminou 2-0/0-2
        r.placarAtual = placar;
      }
    } else if (agora - Date.parse(r.data) > 150 * 60 * 1000) {
      r.resultado = 'encerrado — verificar placar final';
    }
  }

  // Confirmação anti-oscilação: o 2-0/0-2 só é avaliado quando o placar se
  // mantém na checagem seguinte (gol anulado volta atrás e é descartado;
  // outro gol antes da confirmação também descarta, p/ não contar acerto
  // garantido). O minuto guardado é o da primeira vez que o placar foi visto.
  const paraAvaliar = [];
  const vistosAgora = new Set();
  for (const jogo of jogos) {
    if (estado.avaliados[jogo.eventId]) continue;
    const pendente = estado.aguardandoConfirmacao[jogo.eventId];
    if (pendente) {
      const placarAtual = `${jogo.golsCasa}-${jogo.golsVisitante}`;
      if (jogo.status === 2 && placarAtual === pendente.placar) {
        paraAvaliar.push({ jogo, minutoEntrada: pendente.minuto, minutoFonte: pendente.minutoFonte });
        vistosAgora.add(jogo.eventId);
        continue;
      }
      // Placar mudou antes de confirmar: descarta esta ocorrência.
      delete estado.aguardandoConfirmacao[jogo.eventId];
      if (!ehCandidatoFogo(jogo)) continue;
      // Caiu em outro placar candidato (ex.: 2-0 virou 0-2): recomeça a confirmação.
    }
    if (ehCandidatoFogo(jogo)) {
      estado.aguardandoConfirmacao[jogo.eventId] = {
        placar: `${jogo.golsCasa}-${jogo.golsVisitante}`,
        minuto: jogo.minuto,
        minutoFonte: jogo.minutoFonte,
        desde: agoraISO(),
        casa: jogo.casa,
        visitante: jogo.visitante,
        competicao: jogo.competicao,
      };
      vistosAgora.add(jogo.eventId);
    }
  }
  // Pendentes de jogos que sumiram do feed: descarta.
  for (const id of Object.keys(estado.aguardandoConfirmacao)) {
    if (!porId.has(id)) delete estado.aguardandoConfirmacao[id];
  }
  resumo.candidatos = vistosAgora.size;
  resumo.aguardandoConfirmacao = Object.keys(estado.aguardandoConfirmacao).length;

  // Avalia os confirmados, mais cedo primeiro, dentro do orçamento.
  paraAvaliar.sort((a, b) => a.minutoEntrada - b.minutoEntrada);
  const limiteBuscas = MAX_SUBREQUISICOES - RESERVA_TELEGRAM;
  let historicos = 0;
  for (const { jogo, minutoEntrada, minutoFonte } of paraAvaliar) {
    if (historicos >= MAX_HISTORICOS_POR_EXECUCAO || contador.n >= limiteBuscas) break;
    historicos++;
    let avaliacao = null;
    try {
      avaliacao = await avaliarMediaHistorica(env, estado, jogo, contador, limiteBuscas);
    } catch (e) {
      avaliacao = null; // falha de leitura: tenta de novo na próxima checagem
    }
    if (!avaliacao) continue;
    delete estado.aguardandoConfirmacao[jogo.eventId];
    estado.avaliados[jogo.eventId] = true;
    resumo.avaliadosAgora++;
    estado.avaliacoes.push({
      data: agoraISO(),
      eventId: jogo.eventId,
      competicao: jogo.competicao,
      casa: jogo.casa,
      visitante: jogo.visitante,
      minuto: minutoEntrada,
      placarInicial: `${jogo.golsCasa}-${jogo.golsVisitante}`,
      mediaHistorica: avaliacao.mediaHistorica,
      mediaCasa: avaliacao.mediaCasa,
      mediaVisitante: avaliacao.mediaVisitante,
      jogosHistoricoCasa: avaliacao.jogosHistoricoCasa,
      jogosHistoricoVisitante: avaliacao.jogosHistoricoVisitante,
      historicoLido: avaliacao.historicoLido,
      entrou: avaliacao.entrou,
    });
    if (!avaliacao.entrou) continue;
    if (estado.registros.some((r) => r.eventId === jogo.eventId)) continue;
    if (!(await reivindicarNotificacao(env, 'fogo-2a0', jogo.eventId))) continue;

    const registro = {
      criterio: 'fogo-2a0-ate35-media35',
      data: agoraISO(),
      eventId: jogo.eventId,
      competicao: jogo.competicao,
      categoria: categoriaDoJogo(jogo),
      casa: jogo.casa,
      visitante: jogo.visitante,
      minuto: minutoEntrada,
      minutoFonte: minutoFonte || null,
      minutoNotificacao: jogo.minuto,
      placarInicial: `${jogo.golsCasa}-${jogo.golsVisitante}`,
      mediaHistorica: avaliacao.mediaHistorica,
      mediaCasa: avaliacao.mediaCasa,
      mediaVisitante: avaliacao.mediaVisitante,
      jogosHistoricoCasa: avaliacao.jogosHistoricoCasa,
      jogosHistoricoVisitante: avaliacao.jogosHistoricoVisitante,
      totaisCasa: avaliacao.totaisCasa,
      totaisVisitante: avaliacao.totaisVisitante,
      resultado: 'pendente',
      placarAtual: null,
    };
    estado.registros.push(registro);
    resumo.novosFogo++;
    const mensagem =
      '🔥 2 A 0 CEDO, JOGO ABERTO\n' +
      `${jogo.competicao} — ${jogo.casa} x ${jogo.visitante}, ` +
      `${jogo.golsCasa} a ${jogo.golsVisitante} aos ${minutoEntrada}'\n` +
      `Média histórica de gols: ${formatarMedia(avaliacao.mediaHistorica)} ` +
      `(${jogo.casa} ${formatarMedia(avaliacao.mediaCasa)} · ` +
      `${jogo.visitante} ${formatarMedia(avaliacao.mediaVisitante)}, ` +
      'últimos 10 jogos de cada um)';
    try {
      if (await enviarTelegram(env, estado, mensagem, contador)) resumo.avisosEnviados++;
    } catch (e) {
      console.log('falha ao avisar no Telegram', e && e.message);
    }
  }


  // 📈: resolve pendentes (acerto = pelo menos 1 gol; erro = 0-0).
  for (const r of estado.registrosGrafico) {
    if (r.resultado !== 'pendente') continue;
    const jogo = porId.get(r.eventId);
    if (jogo) {
      r.placarAtual = `${jogo.golsCasa}-${jogo.golsVisitante}`;
      if (jogo.status === 3) {
        r.resultado = jogo.golsCasa + jogo.golsVisitante >= 1 ? 'acerto' : 'erro';
      }
    } else if (r.inicio && agora / 1000 - r.inicio > 4 * 60 * 60) {
      r.resultado = 'encerrado — verificar placar final';
    }
  }

  // 📈 LISTA DO DIA: à 00:00 (America/Bahia) monta a lista dos jogos
  // pré-jogo das competições do app que começam nas próximas 24h e manda
  // uma única mensagem ordenada por horário. A avaliação roda em lotes
  // nas checagens de 2 min; a lista sai quando o último candidato é
  // avaliado. Atraso (worker fora do ar à meia-noite): monta assim que
  // voltar, cobrindo as próximas 24h a partir daí. Jogo já começado
  // nunca entra; jogo já avaliado/notificado não entra de novo.
  const hojeBahia = diaBahia(agora);
  if (!estado.listaGraficoPendente &&
      (!estado.ultimaListaGrafico || estado.ultimaListaGrafico.dia !== hojeBahia)) {
    const candidatos = jogos
      .filter((j) => j.status === 1 && j.inicio &&
        j.inicio * 1000 - agora > 0 && j.inicio * 1000 - agora <= JANELA_GRAFICO_MS &&
        !(j.eventId in estado.avaliadosGrafico) &&
        !estado.registrosGrafico.some((r) => r.eventId === j.eventId))
      .filter((j) => ligaDoJogo(j))
      .sort((a, b) => a.inicio - b.inicio)
      .map((j) => ({
        eventId: j.eventId, competicao: j.competicao, casa: j.casa,
        visitante: j.visitante, casaId: j.casaId, visitanteId: j.visitanteId,
        inicio: j.inicio,
      }));
    estado.listaGraficoPendente = {
      dia: hojeBahia,
      criadaEm: agoraISO(),
      janelaFim: Math.floor((agora + JANELA_GRAFICO_MS) / 1000),
      totalCandidatos: candidatos.length,
      pendentes: candidatos,
      selecionados: [],
    };
  }
  const lista = estado.listaGraficoPendente;
  if (lista) {
    resumo.listaGraficoDia = lista.dia;
    resumo.candidatosGrafico = lista.totalCandidatos;
    // Candidato que começou antes de ser avaliado sai da lista (nunca
    // entra retroativamente), registrado na auditoria.
    const aindaFuturos = [];
    for (const candidato of lista.pendentes) {
      const atual = porId.get(candidato.eventId);
      const comecou = candidato.inicio * 1000 <= agora ||
        (atual && atual.status !== 1);
      if (comecou) {
        estado.avaliadosGrafico[candidato.eventId] = candidato.inicio;
        estado.avaliacoesGrafico.push({
          data: agoraISO(), eventId: candidato.eventId,
          competicao: candidato.competicao, casa: candidato.casa,
          visitante: candidato.visitante, inicio: candidato.inicio,
          piso: null, teto: null, mediaEsperada: null, confianca: null,
          amostraCasa: null, amostraVisitante: null, historicoLido: 0,
          entrou: false, motivo: 'começou antes da avaliação da lista',
        });
      } else {
        aindaFuturos.push(candidato);
      }
    }
    lista.pendentes = aindaFuturos;
    // Avalia em lote, mais cedo primeiro, dentro do orçamento.
    let avaliadosGrafico = 0;
    const restantes = [];
    for (const candidato of lista.pendentes) {
      if (avaliadosGrafico >= MAX_GRAFICO_POR_EXECUCAO || contador.n >= limiteBuscas) {
        restantes.push(candidato);
        continue;
      }
      const liga = ligaDoJogo(candidato);
      if (!liga) {
        estado.avaliadosGrafico[candidato.eventId] = candidato.inicio;
        continue;
      }
      avaliadosGrafico++;
      let avaliacao = null;
      try {
        avaliacao = await avaliarGrafico(env, estado, candidato, liga, contador, limiteBuscas);
      } catch (e) {
        avaliacao = null; // falha de leitura: tenta de novo na próxima checagem
      }
      if (!avaliacao) {
        restantes.push(candidato);
        continue;
      }
      estado.avaliadosGrafico[candidato.eventId] = candidato.inicio;
      resumo.avaliadosGraficoAgora++;
      estado.avaliacoesGrafico.push({
        data: agoraISO(), eventId: candidato.eventId, competicao: candidato.competicao,
        casa: candidato.casa, visitante: candidato.visitante, inicio: candidato.inicio,
        piso: avaliacao.piso, teto: avaliacao.teto,
        mediaEsperada: avaliacao.mediaEsperada, confianca: avaliacao.confianca,
        amostraCasa: avaliacao.amostraCasa, amostraVisitante: avaliacao.amostraVisitante,
        historicoLido: avaliacao.historicoLido,
        entrou: avaliacao.entrou, motivo: avaliacao.motivo,
      });
      if (!avaliacao.entrou) continue;
      if (estado.registrosGrafico.some((r) => r.eventId === candidato.eventId)) continue;
      if (!(await reivindicarNotificacao(env, 'grafico-piso22', candidato.eventId))) continue;
      const registro = {
        criterio: 'grafico-piso22-lista24h',
        versao: VERSAO_GRAFICO,
        data: agoraISO(),
        eventId: candidato.eventId,
        competicao: candidato.competicao,
        categoria: liga.categoria,
        casa: candidato.casa,
        visitante: candidato.visitante,
        inicio: candidato.inicio,
        piso: avaliacao.piso,
        teto: avaliacao.teto,
        mediaEsperada: avaliacao.mediaEsperada,
        confianca: avaliacao.confianca,
        amostraCasa: avaliacao.amostraCasa,
        amostraVisitante: avaliacao.amostraVisitante,
        amostraCasaLiga: avaliacao.amostraCasaLiga,
        amostraVisitanteLiga: avaliacao.amostraVisitanteLiga,
        fallbackCasa: avaliacao.fallbackCasa,
        fallbackVisitante: avaliacao.fallbackVisitante,
        resultado: 'pendente',
        placarAtual: null,
      };
      estado.registrosGrafico.push(registro);
      lista.selecionados.push(registro);
      resumo.novosGrafico++;
    }
    lista.pendentes = restantes;
    lista.selecionados.sort((a, b) => a.inicio - b.inicio);
    // Lista completa: claim do dia e envio único (dia vazio também avisa).
    if (!lista.pendentes.length) {
      if (await reivindicarListaGrafico(env, lista.dia)) {
        let enviouTudo = true;
        for (const mensagem of montarMensagensListaGrafico(lista)) {
          try {
            if (await enviarTelegram(env, estado, mensagem, contador)) {
              resumo.avisosEnviados++;
            } else {
              enviouTudo = false;
            }
          } catch (e) {
            enviouTudo = false;
            console.log('falha ao enviar lista 📈 no Telegram', e && e.message);
          }
        }
        if (enviouTudo) {
          estado.ultimaListaGrafico = {
            dia: lista.dia,
            enviadaEm: agoraISO(),
            totalJogos: lista.selecionados.length,
            totalCandidatos: lista.totalCandidatos,
            janelaFim: lista.janelaFim,
          };
          estado.listaGraficoPendente = null;
          resumo.listaGraficoEnviada = true;
          resumo.listaGraficoTotal = lista.selecionados.length;
        } else {
          // Não marcou como enviada: libera o claim e tenta de novo na
          // próxima checagem, sem reavaliar nem duplicar registros.
          await liberarClaimListaGrafico(env, lista.dia);
        }
      }
    }
  }

  // Limpeza: avaliados de jogos fora do feed e tetos de segurança.
  for (const id of Object.keys(estado.avaliados)) {
    if (!porId.has(id)) delete estado.avaliados[id];
  }
  if (estado.avaliacoes.length > 300) estado.avaliacoes = estado.avaliacoes.slice(-300);
  if (estado.registros.length > 1000) estado.registros = estado.registros.slice(-1000);
  for (const [id, inicio] of Object.entries(estado.avaliadosGrafico)) {
    if (inicio && agora / 1000 - inicio > 48 * 60 * 60) delete estado.avaliadosGrafico[id];
  }
  if (estado.avaliacoesGrafico.length > 300) estado.avaliacoesGrafico = estado.avaliacoesGrafico.slice(-300);
  if (estado.registrosGrafico.length > 2000) estado.registrosGrafico = estado.registrosGrafico.slice(-2000);
  const idsCache = Object.keys(estado.cacheTimes);
  if (idsCache.length > 400) {
    idsCache.sort((a, b) => (estado.cacheTimes[a].ts || 0) - (estado.cacheTimes[b].ts || 0));
    for (const id of idsCache.slice(0, idsCache.length - 400)) delete estado.cacheTimes[id];
  }

  estado.ultimaVerificacao = agoraISO();
  estado.ultimaExecucao = { quando: agoraISO(), ...resumo, subrequisicoes: contador.n };
  await salvarEstado(env, estado);
  resumo.subrequisicoes = contador.n;
  resumo.totalRegistros = estado.registros.length;
  resumo.totalRegistrosGrafico = estado.registrosGrafico.length;
  resumo.aguardandoConfirmacao = Object.keys(estado.aguardandoConfirmacao).length;
  return resumo;
}

async function rotaTeste(env) {
  const estado = await carregarEstado(env);
  const contador = { n: 0 };
  if (!env.TELEGRAM_BOT_TOKEN) {
    return texto('Falta o secret TELEGRAM_BOT_TOKEN no Worker (Settings → Variables and Secrets).', 400);
  }
  const enviou = await enviarTelegram(
    env, estado,
    '🔥 2 A 0 CEDO, JOGO ABERTO\n' +
    'TESTE — Time da Casa x Time Visitante, 2 a 0 aos 20\'\n' +
    'Média histórica de gols: 3,87 (Time da Casa 4,10 · Time Visitante 3,64, ' +
    'últimos 10 jogos de cada um)\n' +
    '(notificação de teste do checador Gol fire)',
    contador
  );
  await salvarEstado(env, estado); // guarda o chat_id detectado / o reset da amostra
  return texto(enviou
    ? 'Notificação de teste enviada para o seu Telegram. 🔥'
    : 'Não consegui detectar seu chat. Manda /start para o bot no Telegram e tenta de novo.');
}

async function rotaDebug(env) {
  const estado = await carregarEstado(env);
  const contador = { n: 0 };
  const saida = {
    quando: agoraISO(),
    versaoAmostra: VERSAO_AMOSTRA,
    baseFeedEmUso: estado.baseFeedOk,
    totalRegistros: estado.registros.length,
    aguardandoConfirmacao: estado.aguardandoConfirmacao,
  };
  let jogos;
  try {
    jogos = await listarJogos(env, estado, contador);
  } catch (e) {
    saida.erroAoListarJogos = String(e && e.message ? e.message : e);
    saida.subrequisicoes = contador.n;
    return json(saida);
  }
  const porStatus = {};
  for (const j of jogos) porStatus[String(j.status)] = (porStatus[String(j.status)] || 0) + 1;
  const aoVivo = jogos.filter((j) => j.status === 2);
  saida.totalJogosLidos = jogos.length;
  saida.jogosPorStatus = porStatus;
  saida.aoVivo = aoVivo.length;
  saida.candidatosAgora = aoVivo.filter(ehCandidatoFogo).map((j) => ({
    competicao: j.competicao, casa: j.casa, visitante: j.visitante,
    placar: `${j.golsCasa}-${j.golsVisitante}`, minuto: j.minuto,
    minutoFonte: j.minutoFonte, jaAvaliado: Boolean(estado.avaliados[j.eventId]),
    aguardandoConfirmacao: Boolean(estado.aguardandoConfirmacao[j.eventId]),
    bruto: j.bruto,
  }));
  saida.amostraAoVivo = aoVivo.slice(0, 10).map((j) => ({
    competicao: j.competicao, casa: j.casa, visitante: j.visitante,
    placar: `${j.golsCasa}-${j.golsVisitante}`,
    status: j.status, minuto: j.minuto, minutoFonte: j.minutoFonte,
    periodo: j.periodo, bruto: j.bruto,
  }));
  saida.subrequisicoes = contador.n;
  return json(saida);
}

async function rotaStatus(env) {
  const estado = await carregarEstado(env);
  if (estado._resetouAmostra || estado._migrouDedupe || estado._migrouGrafico) {
    await salvarEstado(env, estado); // grava o zero / a migração de dedupe
  }
  const contar = (filtro) => estado.registros.filter(filtro).length;
  const resumirRegistro = (r) => ({
    competicao: r.competicao,
    casa: r.casa,
    visitante: r.visitante,
    minuto: r.minuto,
    placarInicial: r.placarInicial,
    mediaHistorica: r.mediaHistorica ?? null,
    mediaCasa: r.mediaCasa ?? null,
    mediaVisitante: r.mediaVisitante ?? null,
    jogosHistoricoCasa: r.jogosHistoricoCasa ?? null,
    jogosHistoricoVisitante: r.jogosHistoricoVisitante ?? null,
    resultado: r.resultado,
    placarAtual: r.placarAtual || null,
    registradoEm: r.data,
  });
  return json({
    versaoAmostra: VERSAO_AMOSTRA,
    criterio: '🔥 placar 2-0 ou 0-2 até o minuto 35 e média histórica de gols dos dois times >= 3,5 ' +
      '(média do total de gols nos últimos 10 jogos de cada time, sem amistosos, média entre os dois); ' +
      'acerto = mais 1 gol depois da entrada; erro = terminar 2-0/0-2',
    ultimaVerificacao: estado.ultimaVerificacao || null,
    dedupe: {
      versao: estado.versaoDedupe || null,
      duplicadosRemovidos: estado._duplicadosRemovidos || 0,
    },
    totalRegistros: estado.registros.length,
    fogo: {
      total: contar(() => true),
      acertos: contar((r) => r.resultado === 'acerto'),
      erros: contar((r) => r.resultado === 'erro'),
      pendentes: contar((r) => r.resultado === 'pendente'),
      anulados: contar((r) => String(r.resultado).startsWith('anulado')),
      encerradosSemConfirmar: contar((r) => r.resultado === 'encerrado — verificar placar final'),
    },
    versaoGrafico: VERSAO_GRAFICO,
    criterioGrafico: '📈 piso do intervalo de gols esperados >= 2,2 (competições do app; amostra ' +
      'últimos 10 casa/fora na mesma competição, mínimo 5, fallback só copa/continental; lambdas de ' +
      'médias simples, sem ensemble/xG — ver fidelidade no código), lista do dia à 00:00 ' +
      '(America/Bahia) com os jogos das próximas 24h, amostra contínua desde a versão 6h; ' +
      'acerto = pelo menos 1 gol; erro = 0-0',
    ultimaListaGrafico: estado.ultimaListaGrafico || null,
    listaGraficoPendente: estado.listaGraficoPendente ? {
      dia: estado.listaGraficoPendente.dia,
      criadaEm: estado.listaGraficoPendente.criadaEm,
      totalCandidatos: estado.listaGraficoPendente.totalCandidatos,
      restantes: estado.listaGraficoPendente.pendentes.length,
      selecionados: estado.listaGraficoPendente.selecionados.length,
    } : null,
    totalRegistrosGrafico: estado.registrosGrafico.length,
    grafico: {
      total: estado.registrosGrafico.length,
      acertos: estado.registrosGrafico.filter((r) => r.resultado === 'acerto').length,
      erros: estado.registrosGrafico.filter((r) => r.resultado === 'erro').length,
      pendentes: estado.registrosGrafico.filter((r) => r.resultado === 'pendente').length,
      encerradosSemConfirmar: estado.registrosGrafico.filter(
        (r) => r.resultado === 'encerrado — verificar placar final').length,
    },
    pendentesGrafico: estado.registrosGrafico.filter((r) => r.resultado === 'pendente'),
    recentesGrafico: estado.registrosGrafico.slice(-30),
    avaliacoesGraficoRecentes: estado.avaliacoesGrafico.slice(-30),
    pendentes: estado.registros.filter((r) => r.resultado === 'pendente').map(resumirRegistro),
    recentes: estado.registros.slice(-30).map(resumirRegistro),
    avaliacoesRecentes: estado.avaliacoes.slice(-30),
    aguardandoConfirmacao: Object.values(estado.aguardandoConfirmacao),
    porCategoria: {
      'masculino adulto': contar((r) => r.categoria === 'masculino adulto'),
      feminino: contar((r) => r.categoria === 'feminino'),
      junior: contar((r) => r.categoria === 'junior'),
    },
    ultimaExecucao: estado.ultimaExecucao || null,
    falhasSeguidasDaFonte: estado.falhasSeguidas || 0,
    chatDetectado: Boolean(estado.chatId),
    tokenConfigurado: Boolean(env.TELEGRAM_BOT_TOKEN),
    kvConfigurado: Boolean(env.ESTADO),
    baseFeedEmUso: estado.baseFeedOk,
  });
}

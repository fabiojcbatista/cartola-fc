// Backend intermediário da SUPERLIGA DO FABIÃO — versão CATIMBA.
// O painel continua falando o "idioma" da API antiga do Cartola (/mercado/status,
// /time/id/{id}/{rodada}, /auth/ligas…), mas quem responde é o CATIMBA, através dos
// endpoints PÚBLICOS do CDN dados.catimba.com.br — sem login de terceiros:
//   · /campeonatos.json                         → catálogo (rodada, mercado, nome)
//   · /retrato/{camp}.json                      → ponteiro: rodada consolidada OU ao vivo (base)
//   · /ranking/{camp}/rodada-{n}/times/{p}.json → pontos/posição por rodada (p = 3 primeiros
//                                                 caracteres do hex do ID do time)
//   · /ranking/{camp}/{liga}.json               → classificação da liga (16 times da Superliga)
//   · /ranking/{camp}/{liga}/confrontos.json    → chaveamento do mata-mata por rodada
// O acesso ao painel continua o PORTÃO de sempre: login local (arquivo "passwords") ou a
// API projeto-qa (POST /api/qa/login) — agora criando SESSÃO no servidor, que é quem
// libera /api/cartola/*.
// Requer Node.js 18 ou superior. Não exige dependências externas.
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
// LOCAL: ouve só na própria máquina (127.0.0.1) — o painel roda no mesmo computador.
// NUVEM (Render e afins): esses serviços definem PORT (e RENDER) e só acessam o servidor pelo
// endereço público — 127.0.0.1 deixaria o deploy "no ar, mas inalcançável".
const EM_NUVEM = !!(process.env.PORT || process.env.RENDER);
const HOST = process.env.HOST || (EM_NUVEM ? "0.0.0.0" : "127.0.0.1");
const SESSION_COOKIE_TTL = 7 * 24 * 60 * 60; // o cookie local dura 7 dias
const COOKIE = "sf_session";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36";
const ROOT = __dirname;

// ===== Configuração da LIGA no Catimba (tudo público no CDN — sem conta) =====
// Defaults = Superliga do Fabião no Catimba: Serie A, liga "TESTE MATA-MATA JP0211",
// time do Fabio = "Super fabiao parciais fc". Troque pelas variáveis de ambiente.
const CATIMBA_CDN = (process.env.CATIMBA_CDN || "https://dados.catimba.com.br").replace(/\/+$/, "");
const CATIMBA_CAMP = process.env.CATIMBA_CAMP || "e1070f4fc4ab5a1035dadeca7d9a4f07bb96ad3e"; // Serie A
const CATIMBA_LIGA = process.env.CATIMBA_LIGA || "06fd1840-cb84-45a8-ad90-48924463dea3";    // TESTE MATA-MATA JP0211
const CATIMBA_MEU_TIME = process.env.CATIMBA_MEU_TIME || "7b942ba4-e573-4bbc-8087-740541e83f29"; // Super fabiao parciais fc
const CATIMBA_LIGA_NOME = process.env.CATIMBA_LIGA_NOME || "TESTE MATA-MATA JP0211";
const CATIMBA_LIGA_FORMATO = String(process.env.CATIMBA_LIGA_FORMATO || "MATA_MATA").toUpperCase(); // MATA_MATA | CLASSICA
const CATIMBA_LIGA_RODADA_INI = num(process.env.CATIMBA_LIGA_RODADA_INI) ?? null; // default: menor rodada dos confrontos
const CATIMBA_LIGA_RODADA_FIM = num(process.env.CATIMBA_LIGA_RODADA_FIM) ?? null; // default: calculado pelo nº de times
const LIGA_SLUG = "superliga-catimba"; // slug fixo que o painel usa para pedir os detalhes

const sessions = new Map(); // sessionId -> sessão (só na memória)

// v50 — cabeçalhos de segurança em TODAS as respostas + gzip quando o cliente aceita.
const CAB_SEGURANCA = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains"
};
const CSP_PAINEL = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: https:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; " +
  "base-uri 'self'; form-action 'self'; object-src 'none'";
function send(res, status, body, type = "text/plain; charset=utf-8", extra = {}) {
  const headers = { "Content-Type": type, ...CAB_SEGURANCA, ...extra };
  if (String(type).toLowerCase().startsWith("text/html")) headers["Content-Security-Policy"] = CSP_PAINEL;
  const req = res.req;
  if (req && status === 200 && !headers["Content-Encoding"] && Buffer.byteLength(body) > 1024 &&
      String(req.headers["accept-encoding"] || "").toLowerCase().includes("gzip")) {
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    res.writeHead(status, headers);
    res.end(zlib.gzipSync(Buffer.isBuffer(body) ? body : Buffer.from(body)));
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}
function sendJson(res, status, obj, extra = {}) {
  send(res, status, JSON.stringify(obj), "application/json; charset=utf-8", { "Cache-Control": "no-store", ...extra });
}
function num(v) { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; }

function sessionIdFrom(req) {
  const m = (req.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([a-f0-9]+)"));
  return m ? m[1] : null;
}
function getSession(req) {
  const sid = sessionIdFrom(req);
  const s = sid && sessions.get(sid);
  if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(sid); return null; }
  return s;
}
function criarSessaoLocal(req, res, nome, nivel) {
  const old = sessionIdFrom(req);
  if (old) sessions.delete(old);
  const sid = crypto.randomBytes(24).toString("hex");
  const ttl = 30 * 24 * 60 * 60;
  sessions.set(sid, { kind: "local", nome, nivel, expires: Date.now() + ttl * 1000 });
  return { "Set-Cookie": cookieHeader(req, sid, ttl) };
}
function cookieHeader(req, value, maxAgeSec) {
  // Atrás de proxy HTTPS (a nuvem manda X-Forwarded-Proto) o cookie pode (e deve) ir com Secure.
  const seguro = req && String(req.headers["x-forwarded-proto"] || "").toLowerCase().includes("https") ? "; Secure" : "";
  return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${seguro}`;
}

function readJson(req, limit = 10000) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", c => { raw += c; if (raw.length > limit) { reject(new Error("grande demais")); req.destroy(); } });
    req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}
// Bloqueia chamadas de POST vindas de outros sites (CSRF).
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

/* ===== Camada Catimba: cache do CDN + tradução para o formato do painel =====
   O painel foi construído para a API do Cartola (IDs numéricos, pontos.campeonato,
   chaves_mata_mata…). Em vez de reescrever o painel, ESTE servidor traduz: cada endpoint
   público do Catimba vira a resposta que o painel já sabe ler. Os IDs numéricos são
   derivados do UUID do Catimba (12 primeiros caracteres hex) — determinísticos e únicos
   (verificado na montagem do mapa da liga). */
const cacheCDN = new Map(); // caminho -> {corpo, quando, ttl}
let fetchesCDN = 0; // nº de idas REAIS à rede (para o cabeçalho X-SF-Cache MISS/HIT)
async function cdnGet(caminho, ttlMs) {
  if (!caminho.startsWith("/")) caminho = "/" + caminho; // retrato.base vem SEM barra inicial
  const c = cacheCDN.get(caminho);
  if (c && Date.now() - c.quando < c.ttl) return c.corpo;
  if (c && Date.now() - c.quando < c.ttl) return c.corpo;
  let r;
  try {
    fetchesCDN++;
    r = await fetch(CATIMBA_CDN + caminho, {
      headers: { "Accept": "application/json", "User-Agent": UA },
      signal: AbortSignal.timeout(20000)
    });
  } catch (e) {
    e.url = CATIMBA_CDN + caminho; // log de diagnóstico
    throw e;
  }
  if (!r.ok) { const e = new Error("CDN Catimba HTTP " + r.status + " em " + caminho); e.status = r.status; throw e; }
  const corpo = await r.json();
  cacheCDN.set(caminho, { corpo, quando: Date.now(), ttl: ttlMs });
  return corpo;
}
const semAcento = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const slugify = s => semAcento(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "time";
const prefixoDe = uuid => String(uuid).replace(/-/g, "").slice(0, 3);
const idNumerico = uuid => parseInt(String(uuid).replace(/-/g, "").slice(0, 12), 16);

// Catálogo de campeonatos (5 min de cache).
async function getCamp() {
  const lista = await cdnGet("/campeonatos.json", 5 * 60 * 1000);
  const camp = (Array.isArray(lista) ? lista : []).find(c => c && c.id === CATIMBA_CAMP);
  if (!camp) throw new Error("Campeonato " + CATIMBA_CAMP + " não encontrado no Catimba.");
  return camp;
}
// Retrato: rodada consolidada (base ranking/.../rodada-N/) OU ao vivo (base r/{camp}/{carimbo}/).
async function getRetrato() {
  return cdnGet("/retrato/" + encodeURIComponent(CATIMBA_CAMP) + ".json", 30 * 1000);
}
// Classificação da liga (5 min): {total, times:[{posicao,timeId,nome,escudoUrl}]} + mapas de ID.
let cacheLiga = null;
async function getLiga() {
  if (cacheLiga && Date.now() - cacheLiga.quando < 5 * 60 * 1000) return cacheLiga.dados;
  const rk = await cdnGet(`/ranking/${encodeURIComponent(CATIMBA_CAMP)}/${encodeURIComponent(CATIMBA_LIGA)}.json`, 5 * 60 * 1000);
  const times = (rk.times || []).map(t => ({ posicao: t.posicao, timeId: t.timeId, nome: t.nome, escudoUrl: t.escudoUrl || null, num: idNumerico(t.timeId) }));
  const porNum = new Map(), porUuid = new Map();
  for (const t of times) {
    if (porNum.has(t.num)) throw new Error("Colisão de IDs numéricos no Catimba (time " + t.nome + ").");
    porNum.set(t.num, t); porUuid.set(t.timeId, t);
  }
  const dados = { total: num(rk.total) ?? times.length, times, porNum, porUuid };
  cacheLiga = { dados, quando: Date.now() };
  return dados;
}
// Confrontos da liga (5 min): {rodadas:[{rodada, confrontos:[{a,b,pontosA?,pontosB?,resultado?}]}], times:{}}
async function getConfrontos() {
  return cdnGet(`/ranking/${encodeURIComponent(CATIMBA_CAMP)}/${encodeURIComponent(CATIMBA_LIGA)}/confrontos.json`, 5 * 60 * 1000);
}
// Primeira rodada da liga: configurada, ou a menor rodada dos confrontos.
async function ligaRodadaIni() {
  if (CATIMBA_LIGA_RODADA_INI) return CATIMBA_LIGA_RODADA_INI;
  try {
    const cf = await getConfrontos();
    const rodadas = (cf.rodadas || []).map(r => num(r.rodada)).filter(r => r !== null);
    if (rodadas.length) return Math.min(...rodadas);
  } catch { /* sem confrontos ainda: cai no padrão */ }
  return 1;
}
// Dados do time (UUID) na rodada, SOB A ÓTICA DA NOSSA LIGA: {pontos, posicao, total, acumulado, posicaoAcumulado}.
// Rodada anterior à consolidada: arquivo definitivo (cache 1 h). Rodada ao vivo: retrato.base (cache 45 s).
async function dadosTimeNaRodada(uuid, rodada) {
  const ret = await getRetrato();
  let base, ttl;
  if (rodada < num(ret.rodada)) { base = `ranking/${encodeURIComponent(CATIMBA_CAMP)}/rodada-${rodada}/`; ttl = 60 * 60 * 1000; }
  else if (rodada === num(ret.rodada) && String(ret.status).toUpperCase() === "AO_VIVO" && ret.base) {
    base = String(ret.base); ttl = 45 * 1000;
  } else if (rodada === num(ret.rodada)) { base = `ranking/${encodeURIComponent(CATIMBA_CAMP)}/rodada-${rodada}/`; ttl = 60 * 60 * 1000; }
  else return null; // rodada futura: sem dados
  try {
    const d = await cdnGet(base + "times/" + prefixoDe(uuid) + ".json", ttl);
    return (d && d.times && d.times[uuid] && d.times[uuid][CATIMBA_LIGA]) || null;
  } catch (e) {
    if (e.status === 404) return null; // time sem arquivo nesta rodada (não jogou / não existia)
    throw e;
  }
}
// Acumulado do time na liga: a rodada mais recente que já tem acumulado (normalmente a 1ª tentativa).
async function acumuladoTime(uuid) {
  const ret = await getRetrato();
  const ini = await ligaRodadaIni();
  for (let r = num(ret.rodada) || ini; r >= ini; r--) {
    const e = await dadosTimeNaRodada(uuid, r);
    if (e && e.acumulado != null) return e;
  }
  return null;
}
function faseNome(left) {
  return left <= 2 ? "Final" : left === 4 ? "Semifinal" : left === 8 ? "Quartas de final" : left === 16 ? "Oitavas de final" : left === 32 ? "1ª fase (32 times)" : left + " times";
}
// Dados "no formato Cartola" da liga inteira (info + linhas do ranking + chaveamento).
async function ligaInfo() {
  const [camp, ini, liga] = await Promise.all([getCamp(), ligaRodadaIni(), getLiga()]);
  const nTimes = liga.times.length || liga.total;
  const mata = CATIMBA_LIGA_FORMATO === "MATA_MATA";
  const fim = CATIMBA_LIGA_RODADA_FIM ?? (mata ? ini + Math.max(1, Math.round(Math.log2(Math.max(2, nTimes)))) - 1 : num(camp.ultimaRodada) || 38);
  return {
    slug: LIGA_SLUG, nome: CATIMBA_LIGA_NOME,
    descricao: "Catimba • " + (camp.nome || "campeonato"),
    quantidade_times: nTimes, total_times_liga: liga.total,
    inicio_rodada: ini, fim_rodada: fim,
    mata_mata: mata, finalizada: false
  };
}
async function ligaDetalhe() {
  const info = await ligaInfo();
  const liga = await getLiga();
  const ini = info.inicio_rodada;
  const nTimes = info.quantidade_times;
  const linhas = await Promise.all(liga.times.map(async t => {
    const ac = await acumuladoTime(t.timeId).catch(() => null);
    return {
      time_id: t.num, nome: t.nome, slug: slugify(t.nome),
      url_escudo_png: t.escudoUrl, foto_trofeu: t.escudoUrl,
      pontos: { campeonato: ac ? ac.acumulado : null },
      // Classificação oficial (1..N) do ranking público do Catimba. No mata-mata o
      // posicaoAcumulado é por chave (vários "1"), então ele fica como reserva.
      ranking: { campeonato: t.posicao ?? (ac && ac.posicaoAcumulado != null ? ac.posicaoAcumulado : null) }
    };
  }));
  linhas.sort((a, b) => (num(a.ranking.campeonato) ?? 999) - (num(b.ranking.campeonato) ?? 999));
  const meuUuid = liga.porUuid.get(CATIMBA_MEU_TIME);
  const meu = meuUuid ? (linhas.find(l => l.time_id === meuUuid.num) || null) : null;
  // Chaveamento (formato chaves_mata_mata do painel): confronto por rodada com vencedor.
  let chaves = null;
  try {
    const cf = await getConfrontos();
    chaves = {};
    for (const rd of cf.rodadas || []) {
      const r = num(rd.rodada);
      if (r === null || !Array.isArray(rd.confrontos)) continue;
      chaves[r] = rd.confrontos.map(c => {
        const a = idNumerico(c.a), b = idNumerico(c.b);
        const left = nTimes / Math.pow(2, r - ini);
        return {
          tipo_fase: faseNome(left),
          time_mandante_id: a, time_visitante_id: b,
          vencedor_id: c.resultado === "A" ? a : c.resultado === "B" ? b : null
        };
      });
    }
  } catch { chaves = null; } // sem confrontos: liga de pontos corridos
  // O meu time está eliminado? (existe confronto dele com vencedor diferente dele)
  if (meu && chaves) {
    let eliminado = false;
    for (const arr of Object.values(chaves)) for (const c of arr) {
      if ((c.time_mandante_id === meu.time_id || c.time_visitante_id === meu.time_id) &&
          c.vencedor_id != null && c.vencedor_id !== meu.time_id) eliminado = true;
    }
    meu.eliminado = eliminado; // o painel usa isto para mostrar "Eliminado na <fase>"
  }
  return { liga: info, times: linhas, time_usuario: meu, chaves_mata_mata: chaves };
}
// mercado/status no formato do painel: rodada_atual 1..38, status_mercado 1/2/4/6.
async function mercadoStatus() {
  const [camp, ret] = await Promise.all([getCamp(), getRetrato()]);
  const ultima = num(camp.ultimaRodada) || 38;
  const consolidada = num(ret.rodada) || 0;
  let rodadaAtual, sm, obs;
  if (String(ret.status).toUpperCase() === "AO_VIVO") {
    rodadaAtual = consolidada; sm = 4;
    obs = `Rodada ${consolidada} em andamento — parcial ao vivo (Catimba)`;
  } else if (consolidada >= ultima) {
    rodadaAtual = ultima; sm = 6;
    obs = `Campeonato encerrado — rodada ${consolidada} consolidada (Catimba)`;
  } else {
    rodadaAtual = consolidada + 1;
    sm = String(camp.mercado || "").toUpperCase() === "ABERTO" ? 1 : 2;
    obs = `Mercado ${sm === 1 ? "aberto" : "fechado"} — rodada ${consolidada} consolidada (Catimba)`;
  }
  const ini = await ligaRodadaIni();
  return {
    rodada_atual: rodadaAtual, status_mercado: sm, status_mercado_obs: obs,
    rodada_inicial: ini,
    fechamento: camp.fechamento ?? null,
    catimba: { campeonato: camp.nome || null, liga: CATIMBA_LIGA_NOME, retrato: ret.status, atualizado_em: ret.atualizadoEm ?? null }
  };
}
// Wrapper da rota /time/id: devolve {dados, doCache} (doCache = nada saiu à rede).
async function dadosTimeNaRodadaTime(idNum, rodadaTxt) {
  const liga = await getLiga();
  const t = liga.porNum.get(Number(idNum));
  if (!t) { const e = new Error("Time não encontrado na Superliga do Catimba."); e.status = 404; throw e; }
  const rodada = Number(rodadaTxt);
  const antes = fetchesCDN;
  const d = await dadosTimeNaRodada(t.timeId, rodada);
  if (!d || d.pontos == null) { const e = new Error("Sem pontuação do time na rodada " + rodada + "."); e.status = 404; throw e; }
  return {
    doCache: fetchesCDN === antes,
    dados: { time: { time_id: t.num, nome: t.nome, slug: slugify(t.nome), url_escudo_png: t.escudoUrl, foto_trofeu: t.escudoUrl },
      pontos: d.pontos, pontos_campeonato: d.acumulado ?? null }
  };
}
// Busca de time pelo nome dentro da liga (o painel chama /times?q= e /busca?q=).
async function buscaTimes(q) {
  const alvo = semAcento(q).toLowerCase().trim();
  if (!alvo) return [];
  const liga = await getLiga();
  return liga.times
    .filter(t => semAcento(t.nome).toLowerCase().includes(alvo))
    .slice(0, 20)
    .map(t => ({ id: t.num, time_id: t.num, nome: t.nome, slug: slugify(t.nome), url_escudo_png: t.escudoUrl }));
}

/* ===== v50/v51 — ACESSO: arquivo “passwords” + API projeto-qa ===== */
const PASSWORDS_PATH = process.env.SF_PASSWORDS_PATH || path.join(ROOT, "passwords");
const MSG_BLOQUEIO_ACESSO = "Usuário não permitido, fala com Fabio Batista whatsapp: (51) 99462 2192";
function hashSenha(senha) {
  const salt = crypto.randomBytes(16).toString("hex");
  return "scrypt$" + salt + "$" + crypto.scryptSync(String(senha), salt, 32).toString("hex");
}
function confereSenha(senha, guardado) {
  const g = String(guardado || "");
  if (!g.startsWith("scrypt$")) return null; // formato antigo (texto puro): quem compara é o login (upgrade)
  const [, salt, hash] = g.split("$");
  if (!salt || !hash) return false;
  const calc = crypto.scryptSync(String(senha), salt, 32).toString("hex");
  const a = Buffer.from(calc), b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const tentativasLogin = new Map();
function ipDe(req) {
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || "?";
}
function semQuebra(s) { return String(s || "").replace(/[\r\n\t]+/g, " ").trim(); }
const chaveNome = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim().replace(/\s+/g, " ");
function lerContas() {
  let txt = "";
  try { txt = fs.readFileSync(PASSWORDS_PATH, "utf8"); } catch { return []; }
  const contas = [];
  txt.split(/\r?\n/).forEach(linha => {
    const l = linha.trim();
    if (!l || l.startsWith("#")) return;
    const p = l.split(";");
    if (p.length < 4) return;
    const nivel = num(p[2]);
    if (nivel !== 1 && nivel !== 2 && nivel !== 3) return;
    contas.push({ nome: p[0].trim(), celular: p[1].trim(), nivel, senha: p[3], auto: String(p[4] || "").trim().toLowerCase() === "auto" });
  });
  return contas;
}
function salvarConta(nome, celular, nivel, senha) {
  try {
    if (!fs.existsSync(PASSWORDS_PATH)) {
      fs.writeFileSync(PASSWORDS_PATH,
        "# Superliga do Fabião — base de acesso (v50)\n" +
        "# formato de cada linha: nome;celular;nivel;senha_hash\n" +
        "# nivel 1 ou 2 = entra no painel; nivel 3 = aguardando liberação (bloqueado)\n" +
        "# para liberar um cadastro novo, troque o 3 pelo 1 (ou 2) e salve o arquivo\n" +
        "# v50: as senhas ficam como hash scrypt (linhas antigas em texto puro viram hash no 1º login)\n", "utf8");
    }
    fs.appendFileSync(PASSWORDS_PATH, nome + ";" + celular + ";" + nivel + ";" + senha + "\n", "utf8");
    return true;
  } catch { return false; }
}
// POST /auth/local/login { nome, senha } — lê o arquivo de senhas e localiza usuário + senha.
async function handleLocalLogin(req, res) {
  let body; try { body = await readJson(req); } catch { return sendJson(res, 400, { error: "Requisição inválida." }); }
  const nome = semQuebra(body.nome);
  const senha = String(body.senha || "");
  if (!nome || !senha) return sendJson(res, 400, { error: "Informe nome e senha." });
  const chave = chaveNome(nome) + "|" + ipDe(req);
  const agora = Date.now();
  const recentes = (tentativasLogin.get(chave) || []).filter(t => agora - t < 10 * 60 * 1000);
  if (recentes.length >= 5) {
    return sendJson(res, 429, { error: "Muitas tentativas incorretas. Aguarde 10 minutos antes de tentar de novo." });
  }
  const conta = lerContas().find(c => chaveNome(c.nome) === chaveNome(nome));
  let ok = conta ? confereSenha(senha, conta.senha) : false;
  if (ok === null) { // linha antiga em texto puro: compara, e no acerto grava o hash
    ok = conta.senha === senha;
    if (ok) migrarParaHash(conta.nome, senha);
  }
  if (!conta || !ok) {
    recentes.push(agora);
    tentativasLogin.set(chave, recentes);
    return sendJson(res, 401, { error: "Nome ou senha incorretos. Confira e tente de novo." });
  }
  tentativasLogin.delete(chave);
  if (conta.nivel === 3) return sendJson(res, 200, { permitido: false, bloqueado: true, nivel: 3, error: MSG_BLOQUEIO_ACESSO });
  return sendJson(res, 200, { permitido: true, nivel: conta.nivel, nome: conta.nome, kind: "local" }, criarSessaoLocal(req, res, conta.nome, conta.nivel));
}
function migrarParaHash(nome, senhaAntiga) {
  try {
    const linhas = fs.readFileSync(PASSWORDS_PATH, "utf8").split(/\r?\n/);
    const alvo = chaveNome(nome);
    let mudou = false;
    const novas = linhas.map(l => {
      const t = l.trim();
      if (!t || t.startsWith("#")) return l;
      const p = t.split(";");
      if (p.length >= 4 && p[3] !== "auto" && !p[3].startsWith("scrypt$") && chaveNome(p[0]) === alvo) {
        mudou = true;
        p[3] = hashSenha(senhaAntiga);
        return p.join(";");
      }
      return l;
    });
    if (mudou) fs.writeFileSync(PASSWORDS_PATH, novas.join("\n"), "utf8");
  } catch {}
}
// POST /auth/local/cadastro { nome, celular, senha, confirmar } — grava como nível 3.
async function handleLocalCadastro(req, res) {
  let body; try { body = await readJson(req); } catch { return sendJson(res, 400, { error: "Requisição inválida." }); }
  const nome = String(body.nome || "").trim();
  const celular = String(body.celular || "").trim();
  const senha = String(body.senha || "");
  const confirmar = String(body.confirmar || "");
  if (!nome || nome.length < 3) return sendJson(res, 400, { error: "Informe seu nome (mínimo 3 letras).", campo: "nome", pedirNomeCompleto: true });
  if (nome.includes(";") || celular.includes(";") || senha.includes(";")) return sendJson(res, 400, { error: "Não use o caractere “;” no nome, no celular ou na senha.", campo: "nome" });
  if (/[\r\n\t]/.test(nome + celular + senha)) return sendJson(res, 400, { error: "Nome, celular e senha não podem ter quebras de linha ou tabulação.", campo: "nome" });
  const digitos = celular.replace(/\D/g, "");
  if (digitos.length < 10 || digitos.length > 11) return sendJson(res, 400, { error: "Informe um celular válido com DDD (10 ou 11 números).", campo: "celular" });
  if (senha.length < 6) return sendJson(res, 400, { error: "A senha precisa ter pelo menos 6 caracteres.", campo: "senha" });
  if (senha !== confirmar) return sendJson(res, 400, { error: "As senhas não conferem — a confirmação é diferente da senha.", campo: "confirmar" });
  if (lerContas().some(c => chaveNome(c.nome) === chaveNome(nome))) {
    return sendJson(res, 409, { error: "Não consegui cadastrar esse nome — ele já existe na base ou está incompleto. Escreva seu nome completo.", pedirNomeCompleto: true, campo: "nome" });
  }
  if (!salvarConta(nome, celular, 3, hashSenha(senha))) return sendJson(res, 500, { error: "Não consegui gravar o cadastro no servidor. Tente de novo." });
  return sendJson(res, 200, { ok: true, nivel: 3, aviso: "Cadastro salvo! Ele entra como nível 3 (aguardando liberação) — por enquanto o acesso ainda está bloqueado. Fale com Fabio Batista whatsapp: (51) 99462 2192 para liberar." });
}

/* ===== PROXY da API projeto-qa (portão de acesso) =====
   O painel em https (nuvem) não pode chamar a API do projeto direto do navegador;
   o portão chama /api/qa/... neste servidor. Com o login ACEITO (nível 1/2) o servidor
   também CRIA A SESSÃO — é ela que libera /api/cartola/* (dados do Catimba). */
const QA_API_BASE = (process.env.QA_API_BASE || "http://fabiojcb.atwebpages.com/projeto-qa/api/v1").replace(/\/+$/, "");
async function proxyQa(req, res, rota) {
  let body;
  try { body = await readJson(req); } catch { return sendJson(res, 400, { error: "Requisição inválida (corpo JSON esperado)." }); }
  try {
    const r = await fetch(QA_API_BASE + rota, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(25000)
    });
    const texto = await r.text().catch(() => "");
    let obj; try { obj = JSON.parse(texto); } catch { obj = { error: "Resposta inesperada da API (HTTP " + r.status + ")." }; }
    // v52: login ACEITO pela API (nível 1/2) também autentica no SERVIDOR (sessão local).
    if (rota === "/login" && r.ok) {
      const u = (obj && obj.data && typeof obj.data === "object") ? obj.data : obj;
      const nivel = num(u && u.nivel);
      if (nivel === 1 || nivel === 2) {
        return sendJson(res, r.status, obj, criarSessaoLocal(req, res, (u && u.nome) || String(body.email || "conectado"), nivel));
      }
    }
    return sendJson(res, r.status, obj);
  } catch {
    return sendJson(res, 502, { error: "Não consegui falar com a API do projeto agora. Tente de novo em instantes." });
  }
}

// ===== Rotas =====
const server = http.createServer((req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host}`);

  if (parsed.pathname.startsWith("/auth/")) {
    if (req.method === "POST" && !sameOrigin(req)) return sendJson(res, 403, { error: "Origem não permitida." });
    if (parsed.pathname === "/auth/local/login" && req.method === "POST") return handleLocalLogin(req, res);
    if (parsed.pathname === "/auth/local/cadastro" && req.method === "POST") return handleLocalCadastro(req, res);
    if (parsed.pathname === "/auth/me" && req.method === "GET") {
      const s = getSession(req);
      return sendJson(res, 200, { loggedIn: !!s, kind: s ? (s.kind || "local") : null, nome: s && s.nome, nivel: s && s.nivel, venceEm: s ? s.expires : null });
    }
    if (parsed.pathname === "/auth/logout" && req.method === "POST") {
      const sid = sessionIdFrom(req);
      if (sid) sessions.delete(sid);
      return sendJson(res, 200, { loggedIn: false }, { "Set-Cookie": cookieHeader(req, "", 0) });
    }
    return sendJson(res, 404, { error: "Rota não encontrada." });
  }

  // PROXY da API projeto-qa: rotas de PRÉ-login do portão (login/cadastro).
  if (parsed.pathname.startsWith("/api/qa/")) {
    if (req.method === "POST") {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origem não permitida." });
      if (parsed.pathname === "/api/qa/login") return proxyQa(req, res, "/login");
      if (parsed.pathname === "/api/qa/users") return proxyQa(req, res, "/users");
    }
    return sendJson(res, 404, { error: "Rota não encontrada." });
  }

  // ===== ADAPTER CATIMBA: responde no formato da API antiga do painel =====
  if (parsed.pathname.startsWith("/api/cartola/")) {
    // v50 mantém: o caminho após o prefixo é SEMPRE relativo (sem "//" nem "://") —
    // um caminho absoluto tentaria trocar de host (proxy aberto/SSRF).
    const trecho = parsed.pathname.slice("/api/cartola".length) + parsed.search;
    if (!trecho.startsWith("/") || trecho.startsWith("//") || trecho.includes("://")) {
      return sendJson(res, 400, { error: "Caminho inválido para a API do painel." });
    }
    if (req.method !== "GET") return sendJson(res, 405, { error: "Somente GET." });
    // Portão de verdade: sem sessão (portão QA ou login local) a API do painel não responde.
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: "Acesso restrito — entre com e-mail e senha no portão." });
    const rota = parsed.pathname.slice("/api/cartola".length) || "/";
    const responder = p => p.then(
      dados => sendJson(res, 200, dados),
      erro => {
        console.error("[catimba]", (erro && erro.message) || erro, "| causa:", (erro && erro.cause && (erro.cause.code || erro.cause.message)) || "-", "| url:", (erro && erro.url) || "-");
        return sendJson(res, erro && erro.status === 404 ? 404 : 502, { error: (erro && erro.message) || "Falha ao consultar o Catimba." });
      }
    );
    // /mercado/status — rodada e mercado do campeonato (formato antigo).
    if (rota === "/mercado/status") return responder(mercadoStatus());
    // /auth/time — o time do Fabio na Superliga.
    if (rota === "/auth/time") {
      return responder((async () => {
        const liga = await getLiga();
        const meu = liga.porUuid.get(CATIMBA_MEU_TIME);
        if (!meu) throw new Error("O time configurado (CATIMBA_MEU_TIME) não está na liga do Catimba.");
        return { time: { time_id: meu.num, nome: meu.nome, slug: slugify(meu.nome), url_escudo_png: meu.escudoUrl, foto_trofeu: meu.escudoUrl } };
      })());
    }
    // /auth/ligas — a Superliga (uma liga só, no formato do painel).
    if (rota === "/auth/ligas") {
      return responder((async () => [{ liga: await ligaInfo() }])());
    }
    // /auth/liga/{slug} — detalhe: ranking + chaveamento do mata-mata.
    if (rota.startsWith("/auth/liga/")) {
      const slug = decodeURIComponent(rota.slice("/auth/liga/".length)).split("?")[0];
      if (slug !== LIGA_SLUG) return sendJson(res, 404, { error: "Liga não encontrada." });
      return responder(ligaDetalhe());
    }
    // /auth/competicoes/pontoscorridos — o Catimba não tem essa competição: lista vazia.
    if (rota === "/auth/competicoes/pontoscorridos") return sendJson(res, 200, { competicoes: [] });
    if (rota.startsWith("/auth/competicoes/pontoscorridos/slug/")) return sendJson(res, 404, { error: "Competição não encontrada." });
    // /time/id/{idNumerico}/{rodada} — pontos do time na Superliga na rodada.
    // X-SF-Cache: HIT quando a resposta inteira saiu do cache (nenhuma ida à rede).
    const mTime = rota.match(/^\/time\/id\/(\d+)\/(\d+)$/);
    if (mTime) {
      return dadosTimeNaRodadaTime(mTime[1], mTime[2])
        .then(out => sendJson(res, 200, out.dados, { "X-SF-Cache": out.doCache ? "HIT" : "MISS" }))
        .catch(erro => sendJson(res, erro && erro.status === 404 ? 404 : 502, { error: (erro && erro.message) || "Falha ao consultar o Catimba." }));
    }
    // /times?q= e /busca?q= — busca de time pelo nome dentro da liga.
    if (rota === "/times" || rota === "/busca") {
      const q = parsed.searchParams.get("q") || parsed.searchParams.get("nome") || "";
      return responder(buscaTimes(q));
    }
    return sendJson(res, 404, { error: "Rota não encontrada." });
  }

  // ===== Passa-retorno do CDN público do Catimba (para uso futuro/QA) =====
  if (parsed.pathname.startsWith("/api/catimba/")) {
    if (req.method !== "GET") return sendJson(res, 405, { error: "Somente GET." });
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: "Acesso restrito — entre com e-mail e senha no portão." });
    const caminho = parsed.pathname.slice("/api/catimba".length) + parsed.search;
    // Allowlist: somente os arquivos públicos conhecidos (nada de proxy aberto).
    const ok =
      /^\/campeonatos\.json$/.test(caminho) ||
      /^\/(mercado|pontos|jogos|retrato)\/[\w-]+\.json$/.test(caminho) ||
      /^\/desempenho\/[\w-]+\/[\w-]+\.json$/.test(caminho) ||
      /^\/ranking\/[\w-]+\/[\w-]+\.json$/.test(caminho) ||
      /^\/ranking\/[\w-]+\/[\w-]+\/confrontos\.json$/.test(caminho) ||
      /^\/ranking\/[\w-]+\/rodada-\d+\/times\/[\w-]+\.json$/.test(caminho) ||
      /^\/r\/[\w-]+\/[\w-]+\/times\/[\w-]+\.json$/.test(caminho);
    if (!ok || caminho.includes("..")) return sendJson(res, 400, { error: "Caminho inválido para o CDN do Catimba." });
    const ttl = /^\/retrato\//.test(caminho) ? 30 * 1000 : /^\/r\//.test(caminho) ? 45 * 1000 : 5 * 60 * 1000;
    return cdnGet(caminho, ttl).then(
      dados => sendJson(res, 200, dados),
      erro => sendJson(res, erro && erro.status === 404 ? 404 : 502, { error: (erro && erro.message) || "Falha ao consultar o Catimba." })
    );
  }

  // ALLOWLIST: só o painel é entregue como arquivo (passwords, server.js, README… não).
  if (parsed.pathname === "/" || parsed.pathname === "/index.html") {
    fs.readFile(path.join(ROOT, "index.html"), (err, content) => {
      if (err) return send(res, 500, "Painel não encontrado no servidor");
      send(res, 200, content, "text/html; charset=utf-8", { "Cache-Control": "no-cache" });
    });
    return;
  }
  if (parsed.pathname === "/favicon.ico") return send(res, 204, "");
  return send(res, 404, "Arquivo não encontrado");
});
server.listen(PORT, HOST, () => console.log(EM_NUVEM
  ? `Superliga do Fabião (Catimba) na NUVEM: ouvindo em ${HOST}:${PORT} (a plataforma publica a URL do serviço)`
  : `Superliga do Fabião (Catimba) disponível em http://localhost:${PORT}`));

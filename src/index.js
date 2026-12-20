// Worker do PsiControl: serve os arquivos estáticos do site normalmente
// e cuida da rota /api/ia (proxy seguro para a API da Anthropic — a
// chave fica guardada como variável de ambiente secreta no Cloudflare,
// nunca aparece no navegador).
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/ia' && request.method === 'POST') {
      // So aceita chamadas feitas pelas paginas do proprio PsiControl,
      // para que outros sites nao gastem a chave da Anthropic.
      const origem = request.headers.get('Origin') || '';
      if (origem !== url.origin) {
        return new Response(JSON.stringify({ error: 'Origem nao permitida' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // O cabecalho Origin pode ser forjado fora do navegador: exige tambem login
      const sessaoIa = await sessaoDoPedido(request, env);
      if (!sessaoIa) {
        return jsonResp({ error: 'sessao expirada' }, 401);
      }
      // a IA so e usada pelo modulo de Laudos: exige a mesma liberacao
      if (!sessaoIa.adm) {
        const r = await sb(env, `dados_usuario?usuario_id=eq.${encodeURIComponent(sessaoIa.uid)}&select=dados`);
        const d = r.ok ? (((await r.json())[0] || {}).dados || {}) : {};
        if (!d.acesso_laudos) return jsonResp({ error: 'modulo nao liberado para este usuario' }, 403);
      }

      let body;
      try {
        body = await request.json();
      } catch (e) {
        return new Response(JSON.stringify({ error: 'JSON inválido' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const prompt = body?.prompt;
      if (!prompt || typeof prompt !== 'string') {
        return new Response(JSON.stringify({ error: 'Campo "prompt" é obrigatório' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (!env.ANTHROPIC_API_KEY) {
        return new Response(JSON.stringify({ error: 'ANTHROPIC_API_KEY não configurada no Cloudflare' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          // limite de gasto por chamada
          max_tokens: Math.min(Number(body.max_tokens) || 1000, 4000),
          messages: [{ role: 'user', content: prompt }],
        }),
      });

      const data = await resp.text();
      return new Response(data, {
        status: resp.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Login, troca de senha e acesso ao banco (o navegador nunca fala direto com o Supabase)
    if (url.pathname === '/api/login') return rotaLogin(request, env);
    if (url.pathname === '/api/senha') return rotaSenha(request, env);
    if (url.pathname.startsWith('/api/db/')) return rotaBanco(request, env, url);

    // Download dos backups guardados na nuvem (so com o BACKUP_TOKEN)
    if (url.pathname.startsWith('/api/backup')) {
      return rotaBackup(request, env, url);
    }

    // Tudo que não for /api/* continua sendo servido como arquivo estático normal
    return env.ASSETS.fetch(request);
  },

  // Roda automaticamente no horário do cron definido no wrangler.toml.
  // Faz uma consulta leve ao banco só para contar como atividade e evitar
  // que o projeto gratuito do Supabase seja pausado por inatividade.
  // Agora tambem tira um backup completo do banco a cada execucao.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(manterSupabaseAtivo(env));
    ctx.waitUntil(fazerBackup(env, new Date(controller.scheduledTime)));
  },
};

const SUPABASE_URL = 'https://nntvdmunpudovuiwrccz.supabase.co';
const SUPABASE_KEY = 'sb_publishable_Z5XoCu4LUyMZjnMPCUZ1wg_IgphMzcf';

async function manterSupabaseAtivo(env) {
  // Duas consultas diferentes e bem pequenas, para contar como uso real do banco.
  const tabelas = ['usuarios', 'dados_usuario'];
  for (const tabela of tabelas) {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/${tabela}?select=id&limit=1`, {
        headers: {
          apikey: chaveLeitura(env),
          Authorization: `Bearer ${chaveLeitura(env)}`,
        },
      });
      console.log(`ping supabase ${tabela}: ${r.status}`);
    } catch (e) {
      console.log(`ping supabase ${tabela} falhou: ${e}`);
    }
  }
}

// ===================== BACKUP AUTOMATICO (COFRE) =====================
// A cada execucao do cron (de 4 em 4 horas) le TODAS as tabelas, de todos os
// usuarios, e guarda no KV "BACKUPS" so o que mudou desde a ultima vez.
//
// Como funciona:
//  - Cada registro vira uma "peca": um prontuario, um documento, um usuario...
//    Os dados do painel (dados_usuario) sao divididos por secao, e as listas
//    com id (pacientes, sessoes, relatorios, financeiro...) item por item.
//  - Cada peca e guardada uma unica vez, pelo seu conteudo (obj/<hash>).
//    Se nao mudou, nao e gravada de novo.
//  - Cada vez que algo muda, grava um "ponto" (ponto/<data>): a lista de quais
//    pecas formavam o banco naquele momento. Com ele da para remontar o banco
//    exatamente como estava.
//  - Nada e apagado: versoes antigas e registros excluidos continuam no cofre.

const TABELAS_BACKUP = ['usuarios', 'dados_usuario', 'prontuarios', 'documentos_gerados', 'diario_avaliacao', 'planejamentos'];
const MAX_GRAVACOES_POR_RODADA = 800; // o KV aceita 1000 operacoes por execucao

function chaveLeitura(env) {
  // Depois que o banco for fechado (RLS), so a chave secreta consegue ler tudo.
  return env.SUPABASE_SERVICE_KEY || SUPABASE_KEY;
}

async function lerTabelaInteira(tabela, chave) {
  const linhas = [];
  const passo = 1000;
  for (let ini = 0; ; ini += passo) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${tabela}?select=*&order=id`, {
      headers: { apikey: chave, Authorization: `Bearer ${chave}`, Range: `${ini}-${ini + passo - 1}` },
    });
    if (!r.ok) throw new Error(`${tabela}: HTTP ${r.status} ${await r.text()}`);
    const parte = await r.json();
    linhas.push(...parte);
    if (parte.length < passo) break;
  }
  return linhas;
}

// ---- dividir em pecas / remontar (mesma logica do psibackup.js) ----
const enc = (x) => encodeURIComponent(String(x));
function listaComIds(v) {
  if (!Array.isArray(v) || v.length === 0) return false;
  const vistos = new Set();
  for (const x of v) {
    if (!x || typeof x !== 'object' || Array.isArray(x) || x.id == null) return false;
    const k = String(x.id);
    if (vistos.has(k)) return false;
    vistos.add(k);
  }
  return true;
}
function dividirEmPecas(tabelas) {
  const pecas = {};
  for (const t of TABELAS_BACKUP) {
    for (const row of tabelas[t] || []) {
      if (t !== 'dados_usuario' || !row.dados || typeof row.dados !== 'object') { pecas[`${t}/${enc(row.id)}`] = row; continue; }
      const base = `${t}/${enc(row.id)}`;
      const { dados, ...resto } = row;
      pecas[base] = { ...resto, _campos: Object.keys(row), _secoes: Object.keys(dados) };
      for (const [sec, v] of Object.entries(dados)) {
        if (listaComIds(v)) {
          pecas[`${base}/${enc(sec)}/#ordem`] = v.map(x => x.id);
          v.forEach(x => { pecas[`${base}/${enc(sec)}/${enc(x.id)}`] = x; });
        } else {
          pecas[`${base}/${enc(sec)}`] = v === undefined ? null : v;
        }
      }
    }
  }
  return pecas;
}

async function sha256hex(texto) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function gzip(texto) {
  const stream = new Blob([texto]).stream().pipeThrough(new CompressionStream('gzip'));
  return await new Response(stream).arrayBuffer();
}
async function gunzipTexto(buf) {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}

async function fazerBackup(env, quando) {
  if (!env.BACKUPS) { console.log('backup: KV BACKUPS nao configurado, pulando'); return null; }
  const iso = quando.toISOString();
  const tabelas = {}, contagem = {};
  try {
    for (const t of TABELAS_BACKUP) { tabelas[t] = await lerTabelaInteira(t, chaveLeitura(env)); contagem[t] = tabelas[t].length; }
  } catch (e) {
    console.log('backup FALHOU na leitura: ' + e);
    await env.BACKUPS.put('status/ultimo-erro', JSON.stringify({ quando: iso, erro: String(e) }));
    return null;
  }

  // ultimo ponto gravado: o que ja esta no cofre
  const status = await env.BACKUPS.get('status/ultimo-ok', 'json');
  let anteriores = {};
  if (status && status.ponto) {
    const buf = await env.BACKUPS.get('ponto/' + status.ponto, 'arrayBuffer');
    if (buf) anteriores = JSON.parse(await gunzipTexto(buf)).itens || {};
  }
  const jaNoCofre = new Set(Object.values(anteriores));
  // pecas que uma rodada anterior gravou mas ainda sem ponto (rodada parcial)
  const pendentes = status && status.parcial ? new Set(status.parcial) : new Set();

  const pecas = dividirEmPecas(tabelas);
  const itens = {};
  let gravadas = 0, faltando = 0, bytesNovos = 0;
  const gravadasAgora = [];
  for (const [chave, valor] of Object.entries(pecas)) {
    const txt = JSON.stringify(valor);
    const h = await sha256hex(txt);
    itens[chave] = h;
    if (jaNoCofre.has(h) || pendentes.has(h)) continue;
    if (gravadas >= MAX_GRAVACOES_POR_RODADA) { faltando++; continue; }
    const gz = await gzip(txt);
    await env.BACKUPS.put('obj/' + h, gz);
    jaNoCofre.add(h); gravadasAgora.push(h);
    gravadas++; bytesNovos += gz.byteLength;
  }

  // se uma tabela que tinha dados veio vazia, provavelmente e permissao (RLS)
  const suspeitas = status ? TABELAS_BACKUP.filter(t => contagem[t] === 0 && (status.contagem?.[t] || 0) > 0) : [];

  if (faltando > 0) {
    // ainda nao da para gravar o ponto; a proxima rodada continua
    const meta = { ...(status || {}), parcial: [...pendentes, ...gravadasAgora], ultima_tentativa: iso };
    await env.BACKUPS.put('status/ultimo-ok', JSON.stringify(meta));
    console.log(`backup parcial: ${gravadas} pecas gravadas, ${faltando} ficam para a proxima rodada`);
    return { parcial: true, gravadas, faltando };
  }

  const mudou = JSON.stringify(Object.entries(itens).sort()) !== JSON.stringify(Object.entries(anteriores).sort());
  const novas = Object.keys(itens).filter(k => itens[k] !== anteriores[k]).length;
  const removidas = Object.keys(anteriores).filter(k => !(k in itens)).length;
  let ponto = status ? status.ponto : null;
  if (mudou || !ponto) {
    ponto = iso.slice(0, 19).replace(/:/g, '-');
    const gz = await gzip(JSON.stringify({ versao: 2, criado_em: iso, contagem, itens }));
    const meta = { criado_em: iso, contagem, pecas: Object.keys(itens).length, mudaram: novas, sairam: removidas, bytes_novos: bytesNovos + gz.byteLength };
    await env.BACKUPS.put('ponto/' + ponto, gz, { metadata: meta });
  }
  const meta = { ponto, criado_em: status && !mudou && status.criado_em ? status.criado_em : iso, conferido_em: iso, contagem, suspeitas };
  await env.BACKUPS.put('status/ultimo-ok', JSON.stringify(meta));
  console.log(mudou ? `backup: ponto ${ponto}, ${novas} pecas mudaram, ${removidas} sairam, ${gravadas} gravadas (${bytesNovos} bytes)` : 'backup: nada mudou');
  return { ponto, mudou, mudaram: novas, sairam: removidas, gravadas, bytes_novos: bytesNovos, contagem, suspeitas };
}

// GET /api/backup               -> lista dos pontos (com o que mudou em cada um)
// GET /api/backup/status        -> ultimo backup e ultimo erro
// GET /api/backup/agora         -> roda o backup na hora
// GET /api/backup/ponto/<nome>  -> baixa um ponto (.json.gz)
// GET /api/backup/obj/<hash>    -> baixa uma peca (.json.gz)
// Exige o cabecalho  Authorization: Bearer <BACKUP_TOKEN>  (segredo na Cloudflare).
async function rotaBackup(request, env, url) {
  const json = (o, st = 200) => new Response(JSON.stringify(o, null, 2), { status: st, headers: { 'Content-Type': 'application/json' } });
  if (!env.BACKUP_TOKEN || !env.BACKUPS) return json({ error: 'nao encontrado' }, 404);
  const enviado = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!(await mesmoTexto(enviado, env.BACKUP_TOKEN))) return json({ error: 'nao autorizado' }, 401);
  if (request.method !== 'GET') return json({ error: 'metodo' }, 405);

  const resto = decodeURIComponent(url.pathname.replace(/^\/api\/backup\/?/, ''));
  if (resto === '') {
    const itens = [];
    let cursor;
    do {
      const r = await env.BACKUPS.list({ prefix: 'ponto/', cursor });
      r.keys.forEach(k => itens.push({ nome: k.name.slice(6), ...k.metadata }));
      cursor = r.list_complete ? undefined : r.cursor;
    } while (cursor);
    return json(itens);
  }
  if (resto === 'status') {
    return json({ ultimo_ok: await env.BACKUPS.get('status/ultimo-ok', 'json'), ultimo_erro: await env.BACKUPS.get('status/ultimo-erro', 'json') });
  }
  if (resto === 'agora') return json(await fazerBackup(env, new Date()));
  const m = resto.match(/^(ponto|obj)\/([A-Za-z0-9T\-]+)$/);
  if (!m) return json({ error: 'nao encontrado' }, 404);
  const gz = await env.BACKUPS.get(m[1] + '/' + m[2], 'arrayBuffer');
  if (!gz) return json({ error: 'nao existe' }, 404);
  return new Response(gz, { headers: { 'Content-Type': 'application/gzip' } });
}

async function mesmoTexto(a, b) {
  // comparacao que nao vaza o tamanho do acerto pelo tempo de resposta
  const e = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', e.encode(a)), crypto.subtle.digest('SHA-256', e.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0 && a.length > 0;
}

// ===================== LOGIN E ACESSO AO BANCO =====================
// O banco fica fechado (RLS) para a chave publica. So este worker, com a chave
// secreta (SUPABASE_SERVICE_KEY), le e grava. Ele confere quem esta logado e
// deixa cada usuario mexer apenas nos proprios registros. O admin ve tudo.
//
// Sessao: token assinado com SESSION_SECRET, guardado no navegador (psi_token).

const TABELAS_APP = ['usuarios', 'dados_usuario', 'prontuarios', 'documentos_gerados', 'diario_avaliacao'];
const DURACAO_SESSAO = 30 * 86400; // segundos
const CAMPOS_ACESSO = ['acesso_docs', 'acesso_laudos', 'acesso_prontuario', 'acesso_bpa'];
const TABELA_MODULO = { documentos_gerados: 'acesso_docs', diario_avaliacao: 'acesso_laudos', prontuarios: 'acesso_prontuario' };

const jsonResp = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const deB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function chaveHmac(env) {
  if (!env.SESSION_SECRET) throw new Error('SESSION_SECRET nao configurado');
  return crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function criarToken(env, dados) {
  const corpo = b64url(new TextEncoder().encode(JSON.stringify({ ...dados, exp: Math.floor(Date.now() / 1000) + DURACAO_SESSAO })));
  const assinatura = await crypto.subtle.sign('HMAC', await chaveHmac(env), new TextEncoder().encode(corpo));
  return corpo + '.' + b64url(assinatura);
}
async function lerToken(env, token) {
  try {
    const [corpo, ass] = String(token || '').split('.');
    if (!corpo || !ass) return null;
    const ok = await crypto.subtle.verify('HMAC', await chaveHmac(env), deB64url(ass), new TextEncoder().encode(corpo));
    if (!ok) return null;
    const dados = JSON.parse(new TextDecoder().decode(deB64url(corpo)));
    if (!dados.exp || dados.exp < Date.now() / 1000) return null;
    return dados;
  } catch (e) { return null; }
}

function chaveBanco(env) { return env.SUPABASE_SERVICE_KEY || SUPABASE_KEY; }
async function sb(env, caminho, opcoes = {}) {
  const k = chaveBanco(env);
  return fetch(`${SUPABASE_URL}/rest/v1/${caminho}`, {
    ...opcoes,
    headers: { apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', ...(opcoes.headers || {}) },
  });
}
async function sha256Hex(t) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ===================== SENHAS =====================
// Formato novo: pbkdf2$<iteracoes>$<sal>$<hash> (PBKDF2-SHA256, sal aleatorio por usuario).
// Formato antigo: SHA-256 simples em hexadecimal. Continua aceito e, no login
// certo, a senha e regravada no formato novo (troca gradual, ninguem precisa redefinir).
const PBKDF2_ITER = 100000; // maximo aceito pelo Workers
// lista vazia = todos os logins sao convertidos (testado so com a conta de teste em 15/12/2026)
const CONVERTER_SO = [];

async function pbkdf2(senha, sal, iter) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(senha), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: sal, iterations: iter }, k, 256));
}
async function gerarHashSenha(senha) {
  const sal = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITER}$${b64url(sal)}$${b64url(await pbkdf2(senha, sal, PBKDF2_ITER))}`;
}
// devolve { ok, antigo } — antigo = true quando a senha ainda esta no formato SHA-256 simples
async function conferirSenha(senha, guardado) {
  guardado = String(guardado || '');
  if (!senha || !guardado) return { ok: false, antigo: false };
  if (guardado.startsWith('pbkdf2$')) {
    const [, it, sal, h] = guardado.split('$');
    const iter = Number(it);
    if (!iter || !sal || !h || iter > PBKDF2_ITER) return { ok: false, antigo: false };
    const calc = b64url(await pbkdf2(senha, deB64url(sal), iter));
    return { ok: await mesmoTexto(calc, h), antigo: iter < PBKDF2_ITER };
  }
  return { ok: await mesmoTexto(await sha256Hex(senha), guardado), antigo: true };
}
function podeConverter(login) {
  return !CONVERTER_SO.length || CONVERTER_SO.includes(String(login).toLowerCase());
}

function mesmaOrigem(request) {
  const o = request.headers.get('Origin');
  return !o || o === new URL(request.url).origin;
}

// limite de tentativas erradas por login: 8 a cada 15 minutos
async function tentativas(env, login, errou) {
  if (!env.BACKUPS) return 0;
  const k = 'login-falhas/' + (await sha256Hex(String(login).toLowerCase()));
  const atual = Number(await env.BACKUPS.get(k)) || 0;
  if (errou) await env.BACKUPS.put(k, String(atual + 1), { expirationTtl: 900 });
  return atual;
}

async function rotaLogin(request, env) {
  if (request.method !== 'POST' || !mesmaOrigem(request)) return jsonResp({ error: 'nao permitido' }, 405);
  let b; try { b = await request.json(); } catch (e) { return jsonResp({ error: 'JSON invalido' }, 400); }
  const login = String(b.login || '').trim(), senha = String(b.senha || '');
  if (!login || !senha) return jsonResp({ error: 'Preencha login e senha.' }, 400);
  if ((await tentativas(env, login, false)) >= 8) return jsonResp({ error: 'Muitas tentativas erradas. Espere 15 minutos.' }, 429);
  const r = await sb(env, `usuarios?email=eq.${encodeURIComponent(login)}&select=id,nome,email,senha_hash,ativo`);
  if (!r.ok) return jsonResp({ error: 'Erro no banco' }, 502);
  let [u] = await r.json();
  // login sem diferenca de maiusculas/minusculas ("michellea" acha "MichelleA");
  // so busca assim se o login nao tiver curingas, e exige um unico resultado exato
  if (!u && !/[\\%_*,()]/.test(login)) {
    const r2 = await sb(env, `usuarios?email=ilike.${encodeURIComponent(login)}&select=id,nome,email,senha_hash,ativo`);
    const achados = r2.ok ? (await r2.json()).filter(x => String(x.email).toLowerCase() === login.toLowerCase()) : [];
    if (achados.length === 1) u = achados[0];
  }
  const conf = u ? await conferirSenha(senha, u.senha_hash) : { ok: false };
  if (!u || !u.ativo || !conf.ok) {
    await tentativas(env, login, true);
    return jsonResp({ error: u && !u.ativo ? 'Usuário bloqueado.' : 'Usuário ou senha incorretos.' }, 401);
  }
  // troca gradual: regrava a senha no formato novo (se falhar, o login segue normal)
  if (conf.antigo && podeConverter(u.email)) {
    try {
      await sb(env, `usuarios?id=eq.${encodeURIComponent(u.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ senha_hash: await gerarHashSenha(senha) }) });
    } catch (e) { console.log('conversao de senha falhou: ' + e); }
  }
  const usuario = { id: u.id, nome: u.nome, email: u.email, isAdmin: u.email === 'admin' };
  const token = await criarToken(env, { uid: u.id, adm: usuario.isAdmin });
  return jsonResp({ token, usuario });
}

async function sessaoDoPedido(request, env) {
  return lerToken(env, request.headers.get('X-Psi-Token'));
}

async function rotaSenha(request, env) {
  if (request.method !== 'POST' || !mesmaOrigem(request)) return jsonResp({ error: 'nao permitido' }, 405);
  const s = await sessaoDoPedido(request, env);
  if (!s) return jsonResp({ error: 'sessao expirada' }, 401);
  let b; try { b = await request.json(); } catch (e) { return jsonResp({ error: 'JSON invalido' }, 400); }
  const atual = String(b.atual || ''), nova = String(b.nova || '');
  if (nova.length < 6) return jsonResp({ error: 'A nova senha precisa ter pelo menos 6 caracteres.' }, 400);
  const r = await sb(env, `usuarios?id=eq.${encodeURIComponent(s.uid)}&select=email,senha_hash`);
  const [u] = r.ok ? await r.json() : [];
  if (!u || !(await conferirSenha(atual, u.senha_hash)).ok) return jsonResp({ error: 'Senha atual incorreta.' }, 403);
  const novoHash = podeConverter(u.email) ? await gerarHashSenha(nova) : await sha256Hex(nova);
  const w = await sb(env, `usuarios?id=eq.${encodeURIComponent(s.uid)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ senha_hash: novoHash, senha: '' }) });
  if (!w.ok) return jsonResp({ error: 'Erro ao gravar' }, 502);
  return jsonResp({ ok: true });
}

// tira campos de senha de qualquer resposta da tabela usuarios
function semSenhas(texto) {
  try {
    const d = JSON.parse(texto);
    const limpa = (o) => { if (o && typeof o === 'object') { delete o.senha; delete o.senha_hash; } return o; };
    return JSON.stringify(Array.isArray(d) ? d.map(limpa) : limpa(d));
  } catch (e) { return texto; }
}

async function rotaBanco(request, env, url) {
  if (!mesmaOrigem(request)) return jsonResp({ error: 'origem nao permitida' }, 403);
  const s = await sessaoDoPedido(request, env);
  if (!s) return jsonResp({ error: 'sessao expirada' }, 401);

  const caminho = url.pathname.slice('/api/db/'.length);
  const tabela = decodeURIComponent(caminho);
  if (!TABELAS_APP.includes(tabela)) return jsonResp({ error: 'tabela nao permitida' }, 403);
  const metodo = request.method;
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(metodo)) return jsonResp({ error: 'metodo nao permitido' }, 405);

  let query = url.search ? url.search.slice(1) : '';
  const params = new URLSearchParams(query);
  let corpo = metodo === 'GET' || metodo === 'DELETE' ? undefined : await request.text();
  const prefer = request.headers.get('Prefer') || '';

  if (!s.adm) {
    // nada de upsert, de juntar outras tabelas ou de chamar funcoes
    if (params.has('on_conflict') || /resolution=/i.test(prefer) || (params.get('select') || '').includes('(')) {
      return jsonResp({ error: 'consulta nao permitida' }, 403);
    }
    const uid = encodeURIComponent(s.uid);
    // tabelas de modulo exigem a liberacao correspondente (antes isso so era conferido no navegador)
    const campoModulo = TABELA_MODULO[tabela];
    if (campoModulo) {
      const r = await sb(env, `dados_usuario?usuario_id=eq.${uid}&select=dados`);
      const dadosU = r.ok ? (((await r.json())[0] || {}).dados || {}) : {};
      if (!dadosU[campoModulo]) {
        if (metodo === 'GET') return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
        return jsonResp({ error: 'modulo nao liberado para este usuario' }, 403);
      }
    }
    if (tabela === 'usuarios') {
      if (metodo !== 'GET' && metodo !== 'PATCH') return jsonResp({ error: 'nao permitido' }, 403);
      query += (query ? '&' : '') + `id=eq.${uid}`;
      if (metodo === 'PATCH') {
        let b; try { b = JSON.parse(corpo || '{}'); } catch (e) { return jsonResp({ error: 'JSON invalido' }, 400); }
        const permitido = Object.keys(b).every(k => k === 'nome');
        if (!permitido) return jsonResp({ error: 'so o nome pode ser alterado aqui' }, 403);
      }
    } else {
      // tudo que nao e GET/PATCH/DELETE com filtro do proprio usuario fica bloqueado
      if (metodo !== 'POST') query += (query ? '&' : '') + `usuario_id=eq.${uid}`;
      if (metodo === 'POST' || metodo === 'PATCH') {
        let b; try { b = JSON.parse(corpo || 'null'); } catch (e) { return jsonResp({ error: 'JSON invalido' }, 400); }
        const linhas = Array.isArray(b) ? b : [b];
        if (!linhas.length || linhas.some(l => !l || typeof l !== 'object')) return jsonResp({ error: 'corpo invalido' }, 400);
        for (const l of linhas) {
          if (metodo === 'POST' && String(l.usuario_id) !== String(s.uid)) return jsonResp({ error: 'registro de outro usuario' }, 403);
          if (metodo === 'PATCH' && 'usuario_id' in l && String(l.usuario_id) !== String(s.uid)) return jsonResp({ error: 'registro de outro usuario' }, 403);
        }
        // as liberacoes de modulo (acesso_*) so o admin muda: mantem as que estao no banco
        if (tabela === 'dados_usuario' && linhas.some(l => l.dados)) {
          const r = await sb(env, `dados_usuario?usuario_id=eq.${uid}&select=dados`);
          const atual = r.ok ? ((await r.json())[0] || {}).dados || {} : {};
          for (const l of linhas) if (l.dados && typeof l.dados === 'object') {
            for (const c of CAMPOS_ACESSO) { if (c in atual) l.dados[c] = atual[c]; else delete l.dados[c]; }
          }
          corpo = JSON.stringify(Array.isArray(b) ? linhas : linhas[0]);
        }
      }
    }
  }

  // admin criando ou editando usuario: a senha chega em "senha_nova" e o hash e feito aqui
  if (s.adm && tabela === 'usuarios' && (metodo === 'POST' || metodo === 'PATCH') && corpo) {
    let b; try { b = JSON.parse(corpo); } catch (e) { return jsonResp({ error: 'JSON invalido' }, 400); }
    if (b && !Array.isArray(b) && typeof b.senha_nova === 'string') {
      const nova = b.senha_nova; delete b.senha_nova;
      if (nova.length < 4) return jsonResp({ error: 'senha curta' }, 400);
      const login = b.email || ((await (await sb(env, `${query ? 'usuarios?' + query + '&' : 'usuarios?'}select=email`)).json())[0] || {}).email || '';
      b.senha_hash = podeConverter(login) ? await gerarHashSenha(nova) : await sha256Hex(nova);
      b.senha = '';
      corpo = JSON.stringify(b);
    }
  }

  const cab = { 'Content-Type': 'application/json' };
  if (prefer) cab.Prefer = prefer;
  const range = request.headers.get('Range');
  if (range) cab.Range = range;
  const r = await sb(env, `${caminho}${query ? '?' + query : ''}`, { method: metodo, headers: cab, body: corpo });
  let texto = await r.text();
  if (tabela === 'usuarios' && texto) texto = semSenhas(texto);
  const h = { 'Content-Type': r.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store' };
  const cr = r.headers.get('Content-Range');
  if (cr) h['Content-Range'] = cr;
  return new Response(r.status === 204 ? null : texto, { status: r.status, headers: h });
}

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
    ctx.waitUntil(manterSupabaseAtivo());
    ctx.waitUntil(fazerBackup(env, new Date(controller.scheduledTime)));
  },
};

const SUPABASE_URL = 'https://nntvdmunpudovuiwrccz.supabase.co';
const SUPABASE_KEY = 'sb_publishable_Z5XoCu4LUyMZjnMPCUZ1wg_IgphMzcf';

async function manterSupabaseAtivo() {
  // Duas consultas diferentes e bem pequenas, para contar como uso real do banco.
  const tabelas = ['usuarios', 'dados_usuario'];
  for (const tabela of tabelas) {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/${tabela}?select=id&limit=1`, {
        headers: {
          apikey: SUPABASE_KEY,
          Authorization: `Bearer ${SUPABASE_KEY}`,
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

const TABELAS_BACKUP = ['usuarios', 'dados_usuario', 'prontuarios', 'documentos_gerados', 'diario_avaliacao'];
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

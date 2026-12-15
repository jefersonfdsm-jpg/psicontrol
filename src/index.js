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

// ===================== BACKUP AUTOMATICO =====================
// A cada execucao do cron (de 4 em 4 horas) le TODAS as tabelas, de todos os
// usuarios, compacta e guarda no KV "BACKUPS" da Cloudflare.
// Quanto tempo cada copia fica guardada:
//   - copias de 4 em 4 horas ........ 14 dias
//   - a copia da meia-noite (UTC) ... 180 dias
//   - a copia do dia 1 de cada mes .. para sempre
// Sem o KV configurado no wrangler.toml, o backup simplesmente nao roda.

const TABELAS_BACKUP = ['usuarios', 'dados_usuario', 'prontuarios', 'documentos_gerados', 'diario_avaliacao'];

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
    if (!r.ok && r.status !== 206) throw new Error(`${tabela}: HTTP ${r.status} ${await r.text()}`);
    const parte = await r.json();
    linhas.push(...parte);
    if (parte.length < passo) break;
  }
  return linhas;
}

async function gzip(texto) {
  const stream = new Blob([texto]).stream().pipeThrough(new CompressionStream('gzip'));
  return await new Response(stream).arrayBuffer();
}

async function fazerBackup(env, quando) {
  if (!env.BACKUPS) { console.log('backup: KV BACKUPS nao configurado, pulando'); return; }
  const chave = chaveLeitura(env);
  const dados = {};
  const contagem = {};
  try {
    for (const t of TABELAS_BACKUP) {
      dados[t] = await lerTabelaInteira(t, chave);
      contagem[t] = dados[t].length;
    }
  } catch (e) {
    console.log('backup FALHOU na leitura: ' + e);
    await env.BACKUPS.put('status/ultimo-erro', JSON.stringify({ quando: quando.toISOString(), erro: String(e) }));
    return;
  }

  // Se uma tabela que tinha dados veio vazia, provavelmente e permissao (RLS)
  // e nao exclusao real: avisa no status, mas guarda mesmo assim.
  const anterior = await env.BACKUPS.get('status/ultimo-ok', 'json');
  const suspeitas = anterior ? TABELAS_BACKUP.filter(t => contagem[t] === 0 && (anterior.contagem?.[t] || 0) > 0) : [];

  const iso = quando.toISOString();                // 2026-12-15T04:00:00.000Z
  const dia = iso.slice(0, 10);
  const hora = iso.slice(11, 13);
  const corpo = JSON.stringify({ versao: 1, criado_em: iso, contagem, tabelas: dados });
  const gz = await gzip(corpo);

  const DIA = 86400;
  let ttl = 14 * DIA, tipo = '4h';
  if (hora === '00') { ttl = 180 * DIA; tipo = 'diario'; }
  if (hora === '00' && dia.endsWith('-01')) { ttl = 0; tipo = 'mensal'; }

  const meta = { criado_em: iso, tipo, contagem, bytes: gz.byteLength, suspeitas };
  const opcoes = { metadata: meta };
  if (ttl) opcoes.expirationTtl = ttl;
  await env.BACKUPS.put(`snap/${dia}T${hora}h`, gz, opcoes);
  await env.BACKUPS.put('status/ultimo-ok', JSON.stringify(meta));
  console.log(`backup ok snap/${dia}T${hora}h ${gz.byteLength} bytes`, JSON.stringify(contagem), suspeitas.length ? 'SUSPEITO: ' + suspeitas : '');
}

// GET /api/backup            -> lista das copias (com contagem de linhas)
// GET /api/backup/<nome>     -> baixa uma copia (.json.gz)
// GET /api/backup/status     -> ultimo backup e ultimo erro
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
      const r = await env.BACKUPS.list({ prefix: 'snap/', cursor });
      r.keys.forEach(k => itens.push({ nome: k.name.slice(5), ...k.metadata }));
      cursor = r.list_complete ? undefined : r.cursor;
    } while (cursor);
    return json(itens);
  }
  if (resto === 'status') {
    return json({ ultimo_ok: await env.BACKUPS.get('status/ultimo-ok', 'json'), ultimo_erro: await env.BACKUPS.get('status/ultimo-erro', 'json') });
  }
  if (resto === 'agora') {
    await fazerBackup(env, new Date());
    return json(await env.BACKUPS.get('status/ultimo-ok', 'json'));
  }
  const gz = await env.BACKUPS.get('snap/' + resto, 'arrayBuffer');
  if (!gz) return json({ error: 'copia nao existe' }, 404);
  return new Response(gz, { headers: { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="psicontrol_${resto}.json.gz"` } });
}

async function mesmoTexto(a, b) {
  // comparacao que nao vaza o tamanho do acerto pelo tempo de resposta
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0 && a.length > 0;
}

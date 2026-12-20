// ===================== BPA-I (Boletim de Produção Ambulatorial — SUS) =====================
// Usado pela página Documentos. O Word sai do molde bpa-modelo.js (feito a partir do
// arquivo do próprio usuário); o PDF é uma cópia do mesmo layout em HTML.
// Dados guardados em dados_usuario.dados.bpa = { config, registros:{chave:{...}}, ordem:[chave] }.
(function (G) {
  'use strict';

  // ---------- campos ----------
  // cabeçalho da folha: campo_001..campo_008
  const CAB = ['estabelecimento', 'cnes', 'cnsProf', 'cbo', 'mesAno', 'equipe', 'nomeProf', 'folha'];
  // cada sequência (paciente) tem 25 campos: seq1 = campo_009.., seq2 = campo_034.., seq3 = campo_059..
  const PAC = [
    ['cns', 'Cartão Nacional de Saúde (CNS)'], ['nome', 'Nome do paciente'], ['nasc', 'Data nasc.'],
    ['nacional', 'Nacional.'], ['raca', 'Raça/cor'], ['etnia', 'Etnia'], ['cep', 'CEP'],
    ['ibge', 'Cód. IBGE município'], ['codLogradouro', 'Cod logradouro'], ['endereco', 'Endereço'],
    ['numero', 'Número'], ['complemento', 'Complemento'], ['bairro', 'Bairro'], ['ddd', 'DDD'],
    ['telefone', 'Telefone de contato'], ['email', 'E-mail'], ['dataAtendimento', 'Data do atendimento'],
    ['procedimento', 'Código do procedimento'], ['qtde', 'Qtde'], ['cnpj', 'CNPJ'], ['servico', 'Serviço'],
    ['classificacao', 'Class'], ['cid', 'CID'], ['carater', 'Caráter de atendimento'], ['autorizacao', 'Nº da autorização']
  ];
  const POR_FOLHA = 3;
  const PROCEDIMENTO_PADRAO = '0301070091 / 0301040044';
  const n3 = (n) => 'campo_' + String(n).padStart(3, '0');

  function maiusc(k, v) {
    v = String(v == null ? '' : v).trim();
    return k === 'email' ? v : v.toLocaleUpperCase('pt-BR');
  }

  // valores de uma folha: { campo_001: ..., masc_1: 'X', ... }
  function valoresFolha(cfg, pacs, numFolha) {
    const v = {};
    const cab = { ...cfg, folha: String(numFolha).padStart(2, '0') };
    CAB.forEach((k, i) => { v[n3(i + 1)] = maiusc(k, cab[k]); });
    for (let s = 0; s < POR_FOLHA; s++) {
      const p = pacs[s] || {};
      PAC.forEach(([k], i) => { v[n3(9 + s * 25 + i)] = maiusc(k, p[k]); });
      v['masc_' + (s + 1)] = p.sexo === 'M' ? 'X' : '';
      v['fem_' + (s + 1)] = p.sexo === 'F' ? 'X' : '';
    }
    return v;
  }
  function emFolhas(pacs) {
    const folhas = [];
    for (let i = 0; i < Math.max(pacs.length, 1); i += POR_FOLHA) folhas.push(pacs.slice(i, i + POR_FOLHA));
    return folhas;
  }

  // ---------- tamanho da letra: 12 pt, menor só quando o texto não cabe na caixa ----------
  // largura aproximada de cada letra em Times New Roman negrito (fração do tamanho da letra)
  function unidades(t) {
    let u = 0;
    for (const ch of String(t)) {
      if (/[0-9]/.test(ch)) u += 0.5;
      else if (ch === ' ' || ch === '.' || ch === ',') u += 0.25;
      else if (ch === '/' || ch === '-' || ch === ':' || ch === '(' || ch === ')') u += 0.33;
      else if (/[IÍÌÎÏ]/.test(ch)) u += 0.39;
      else if (/[J]/.test(ch)) u += 0.5;
      else if (/[MWÆ]/.test(ch)) u += 0.97;
      else if (/[a-zà-ÿ@]/.test(ch)) u += 0.56;
      else u += 0.74;
    }
    return u;
  }
  function tamanhoLetra(texto, larguraTw) { // devolve em pontos (12, 11.5, ... no mínimo 6)
    if (!texto || !larguraTw) return 12;
    const u = unidades(texto);
    if (!u) return 12;
    const cabe = (larguraTw / 20) / u;
    return Math.max(6, Math.min(12, Math.floor(cabe * 2) / 2));
  }

  // ---------- Word (.docx) ----------
  const xmlEsc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  function documentXml(modelo, cfg, pacs) {
    const larg = modelo.larguras || {};
    const folhas = emFolhas(pacs).map((grupo, i) => {
      const v = valoresFolha(cfg, grupo, i + 1);
      return modelo.folha.replace(/\{\{(\w+)(@sz)?\}\}/g, (m, k, sz) =>
        sz ? String(Math.round(tamanhoLetra(v[k], larg[k]) * 2)) : xmlEsc(v[k] || ''));
    });
    return modelo.inicio + folhas.join(modelo.quebra) + modelo.fim;
  }

  // ZIP sem compressão (formato "store"), suficiente para o Word abrir
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(b) { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
  function zipStore(arquivos) { // arquivos: [[nome, Uint8Array]]
    const enc = new TextEncoder(), partes = [], central = [];
    const d = new Date();
    const hora = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const data = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    let pos = 0;
    for (const [nome, dados] of arquivos) {
      const nb = enc.encode(nome), crc = crc32(dados);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, hora, true); h.setUint16(12, data, true); h.setUint32(14, crc, true);
      h.setUint32(18, dados.length, true); h.setUint32(22, dados.length, true); h.setUint16(26, nb.length, true); h.setUint16(28, 0, true);
      partes.push(new Uint8Array(h.buffer), nb, dados);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
      c.setUint16(12, hora, true); c.setUint16(14, data, true); c.setUint32(16, crc, true);
      c.setUint32(20, dados.length, true); c.setUint32(24, dados.length, true); c.setUint16(28, nb.length, true);
      c.setUint32(42, pos, true);
      central.push(new Uint8Array(c.buffer), nb);
      pos += 30 + nb.length + dados.length;
    }
    const tamCentral = central.reduce((s, p) => s + p.length, 0);
    const f = new DataView(new ArrayBuffer(22));
    f.setUint32(0, 0x06054b50, true); f.setUint16(8, arquivos.length, true); f.setUint16(10, arquivos.length, true);
    f.setUint32(12, tamCentral, true); f.setUint32(16, pos, true);
    const tudo = [...partes, ...central, new Uint8Array(f.buffer)];
    const out = new Uint8Array(tudo.reduce((s, p) => s + p.length, 0));
    let o = 0; for (const p of tudo) { out.set(p, o); o += p.length; }
    return out;
  }
  function montarDocx(modelo, cfg, pacs) {
    const enc = new TextEncoder();
    const lista = [['[Content_Types].xml', enc.encode(modelo.arquivos['[Content_Types].xml'])]];
    Object.keys(modelo.arquivos).forEach((k) => { if (k !== '[Content_Types].xml') lista.push([k, enc.encode(modelo.arquivos[k])]); });
    lista.push(['word/document.xml', enc.encode(documentXml(modelo, cfg, pacs))]);
    return zipStore(lista);
  }

  // ---------- importar um BPA-I já preenchido (.docx) ----------
  async function lerZip(buf) {
    const u = new Uint8Array(buf), dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
    let fimCd = -1;
    for (let i = u.length - 22; i >= Math.max(0, u.length - 70000); i--) if (dv.getUint32(i, true) === 0x06054b50) { fimCd = i; break; }
    if (fimCd < 0) throw new Error('arquivo não é um .docx válido');
    const total = dv.getUint16(fimCd + 10, true);
    let p = dv.getUint32(fimCd + 16, true);
    const dec = new TextDecoder(), saida = {};
    for (let n = 0; n < total; n++) {
      const metodo = dv.getUint16(p + 10, true), tamC = dv.getUint32(p + 20, true);
      const lNome = dv.getUint16(p + 28, true), lExtra = dv.getUint16(p + 30, true), lCom = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const nome = dec.decode(u.subarray(p + 46, p + 46 + lNome));
      p += 46 + lNome + lExtra + lCom;
      if (nome !== 'word/document.xml') continue;
      const ini = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const bruto = u.subarray(ini, ini + tamC);
      if (metodo === 0) return dec.decode(bruto);
      if (metodo !== 8) throw new Error('compressão não suportada');
      const ds = new Blob([bruto]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return await new Response(ds).text();
    }
    throw new Error('o arquivo não tem word/document.xml');
  }
  const desEsc = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const textoXml = (x) => desEsc((x.match(/<w:t(?: [^>]*)?>[^<]*<\/w:t>|<w:tab\/>/g) || [])
    .map((t) => (t === '<w:tab/>' ? ' ' : t.replace(/<[^>]+>/g, ''))).join(''));
  const semAcento = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
  // Lê caixa por caixa, pelo título de cada uma (os nomes internos dos campos do Word
  // podem estar trocados quando as folhas foram copiadas umas das outras).
  function lerBpaXml(xml) {
    const ROT_CAB = {
      'NOME DO ESTABELECIMENTO DE SAUDE': 'estabelecimento', 'CNES': 'cnes', 'CARTAO NACIONAL DE SAUDE (CNS)': 'cnsProf',
      'CBO': 'cbo', 'MES/ANO': 'mesAno', 'EQUIPE': 'equipe', 'NOME DO PROFISSIONAL': 'nomeProf', 'FOLHA': 'folha'
    };
    const ROT_PAC = {};
    PAC.forEach(([k, rot]) => { ROT_PAC[semAcento(rot)] = k; });
    const folhas = [];
    let f = null, s = -1;
    const re = /<w:tc>([\s\S]*?)<\/w:tc>/g;
    let m;
    while ((m = re.exec(xml))) {
      const tc = m[1];
      const fimP = tc.indexOf('</w:p>');
      if (fimP < 0) continue;
      const rot = semAcento(textoXml(tc.slice(0, fimP)));
      const valor = textoXml(tc.slice(fimP)).replace(/\s+/g, ' ').trim();
      if (rot === 'NOME DO ESTABELECIMENTO DE SAUDE') { f = { cab: {}, seq: [] }; folhas.push(f); s = -1; }
      if (!f) continue;
      const sq = /^SEQUENCIA (\d+)$/.exec(rot);
      if (sq) { s = f.seq.length; f.seq.push({}); continue; }
      if (s < 0) { if (ROT_CAB[rot] && !(rot === 'CNES' && !valor && f.cab.cnes)) f.cab[ROT_CAB[rot]] = valor; continue; }
      const p = f.seq[s];
      if (rot === 'SEXO') {
        const t = semAcento(textoXml(tc.slice(fimP)));
        const iF = t.search(/F\s*EM\./);
        const antes = (iF >= 0 ? t.slice(0, iF) : t).replace(/M\s*ASC\./, '');
        const depois = iF >= 0 ? t.slice(iF).replace(/F\s*EM\./, '') : '';
        if (/X/.test(antes)) p.sexo = 'M'; else if (/X/.test(depois)) p.sexo = 'F';
        continue;
      }
      if (ROT_PAC[rot]) p[ROT_PAC[rot]] = valor;
    }
    const cfg = folhas[0] ? { ...folhas[0].cab } : {};
    delete cfg.folha; delete cfg.mesAno;
    const pacientes = [];
    folhas.forEach((fl) => fl.seq.forEach((p) => { if ((p.nome || '').trim()) pacientes.push(p); }));
    return { config: cfg, pacientes, folhas: folhas.length };
  }

  // ---------- PDF (HTML com o mesmo layout) ----------
  const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const TW = 0.0176389; // 1 twip em mm
  const mm = (tw) => (tw * TW).toFixed(2) + 'mm';
  function folhaHTML(v, larg) {
    const val = (k) => { const t = tamanhoLetra(v[k], larg[k]); return `<div class="v"${t < 12 ? ` style="font-size:${t}pt;line-height:12pt"` : ''}>${esc(v[k])}</div>`; };
    const c = (lab, k, span, extra) => `<td${span > 1 ? ` colspan="${span}"` : ''}${extra || ''}><div class="l">${lab}</div>${k ? val(k) : ''}</td>`;
    const cols = (ws) => `<colgroup>${ws.map((w) => `<col style="width:${(w / 109.06).toFixed(3)}%">`).join('')}</colgroup>`;
    const seq = (s) => {
      const b = 9 + s * 25, k = (i) => n3(b + i);
      const sexo = `<td><div class="l">SEXO</div><div class="sx"><span class="m">M</span><span class="p">asc.</span> <b>${esc(v['masc_' + (s + 1)])}</b> <span class="m">F</span><span class="p">em.</span> <b>${esc(v['fem_' + (s + 1)])}</b></div></td>`;
      return `<tr class="hd" style="height:16.4pt"><td colspan="2" class="sq">SEQUÊNCIA ${s + 1}</td><td colspan="8" class="ct">IDENTIFICAÇÃO DO PACIENTE</td></tr>
<tr style="height:23.5pt">${c('CARTÃO NACIONAL DE SAÚDE (CNS)', k(0), 4)}${c('NOME DO PACIENTE', k(1), 6)}</tr>
<tr style="height:26.8pt">${sexo}${c('DATA NASC.', k(2))}${c('NACIONAL.', k(3))}${c('RAÇA/COR', k(4))}${c('ETNIA', k(5))}${c('CEP', k(6), 3)}${c('CÓD. IBGE MUNICÍPIO', k(7), 2)}</tr>
<tr style="height:23.5pt">${c('COD LOGRADOURO', k(8))}${c('ENDEREÇO', k(9), 7)}${c('NÚMERO', k(10))}${c('COMPLEMENTO', k(11))}</tr>
<tr style="height:23.5pt">${c('BAIRRO', k(12), 3)}${c('DDD', k(13))}${c('TELEFONE DE CONTATO', k(14), 3)}${c('E-MAIL', k(15), 3)}</tr>
<tr class="hd" style="height:11.8pt"><td colspan="10" class="ct">PROCEDIMENTO REALIZADO</td></tr>
<tr style="height:23.5pt">${c('DATA DO ATENDIMENTO', k(16), 2)}${c('CÓDIGO DO PROCEDIMENTO', k(17), 4)}${c('QTDE', k(18), 2)}${c('CNPJ', k(19), 2)}</tr>
<tr style="height:23.5pt">${c('SERVIÇO', k(20))}${c('CLASS', k(21))}${c('CID', k(22))}${c('CARÁTER DE ATENDIMENTO', k(23), 4)}${c('Nº DA AUTORIZAÇÃO', k(24), 3)}</tr>`;
    };
    return `<section class="folha">
<table class="topo">${cols([3305, 6898, 703])}<tr style="height:49pt">
<td class="ms"><div class="ms1">Ministério da Saúde</div><div class="ms2">SUS – Sistema Único de Saúde</div></td>
<td class="tit"><div class="t1">BPA-I</div><div class="t2">Boletim de Produção Ambulatorial&nbsp; |&nbsp; Dados Individualizados</div></td>
<td class="cn"><div class="l" style="color:#555">CNES</div></td></tr></table>
<div class="gap"></div>
<table class="blk">${cols([9232, 1674])}<tr class="hb"><td colspan="2">IDENTIFICAÇÃO DO ESTABELECIMENTO DE SAÚDE</td></tr>
<tr style="height:23.5pt">${c('NOME DO ESTABELECIMENTO DE SAÚDE', n3(1))}${c('CNES', n3(2))}</tr></table>
<div class="gap"></div>
<table class="blk">${cols([6325, 1080, 1889, 1612])}<tr class="hb"><td colspan="4">IDENTIFICAÇÃO DO PROFISSIONAL</td></tr>
<tr style="height:23.5pt">${c('CARTÃO NACIONAL DE SAÚDE (CNS)', n3(3))}${c('CBO', n3(4))}${c('MÊS/ANO', n3(5))}${c('EQUIPE', n3(6))}</tr>
<tr style="height:23.5pt">${c('NOME DO PROFISSIONAL', n3(7), 3)}${c('FOLHA', n3(8))}</tr></table>
<div class="gap2"></div>
<table class="blk pac">${cols([1963, 1289, 1177, 1157, 1577, 412, 432, 352, 925, 1622])}${[0, 1, 2].map(seq).join('')}</table>
<div class="gap"></div>
<table class="blk">${cols([5714, 5192])}<tr style="height:39pt">
<td><div class="rs">RESPONSÁVEL PELO ESTABELECIMENTO DE SAÚDE</div><div class="rb">CARIMBO / RUBRICA: ___________________________</div><div class="rd">DATA:&nbsp; ___/___/______</div></td>
<td><div class="rs">GESTOR MUNICIPAL / ESTADUAL</div><div class="rb">CARIMBO / RUBRICA: ___________________________</div><div class="rd">DATA:&nbsp; ___/___/______</div></td></tr></table>
</section>`;
  }
  function montarHTML(cfg, pacs, larguras) {
    const folhas = emFolhas(pacs).map((g, i) => folhaHTML(valoresFolha(cfg, g, i + 1), larguras || {})).join('');
    return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>BPA-I ${esc(cfg.mesAno || '')}</title><style>
@page{size:A4;margin:${mm(500)}}
*{box-sizing:border-box}
body{margin:0;font-family:Arial,Helvetica,sans-serif;color:#000;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.folha{width:191.5mm;margin:0 auto;page-break-after:always;break-after:page}
.folha:last-child{page-break-after:auto;break-after:auto}
@media screen{body{background:#e9edf1;padding:12px 0}.folha{background:#fff;padding:${mm(500)};width:calc(192mm + ${mm(1000)});min-height:297mm;margin:0 auto 12px;box-shadow:0 2px 10px rgba(0,0,0,.15)}}
table{width:100%;border-collapse:collapse;table-layout:fixed}
td{vertical-align:top;padding:${mm(32)} ${mm(65)};border:0.5pt solid #888;overflow:hidden}
.topo td{border:1pt solid #1F5FA6;vertical-align:middle;padding:${mm(60)} ${mm(100)}}
.ms1{font-weight:bold;color:#1F5FA6;font-size:9pt}.ms2{color:#1F5FA6;font-size:7.5pt}
.tit{background:#1F5FA6;text-align:center;color:#fff}.t1{font-weight:bold;font-size:28pt;line-height:1}.t2{font-size:8.5pt;margin-top:2px}
.cn{text-align:right;padding:${mm(60)} ${mm(100)} ${mm(60)} ${mm(50)}!important}
.hb td{height:11.1pt;background:#1F5FA6;color:#fff;font-weight:bold;font-size:8.5pt;text-align:center;border:0.5pt solid #1F5FA6;padding:${mm(20)} ${mm(50)};vertical-align:middle}
.hd td{background:#D6E4F0;color:#1F5FA6;font-weight:bold;font-size:8pt;border:0.5pt solid #1F5FA6;padding:${mm(20)} ${mm(50)};vertical-align:middle}
.hd td.ct{text-align:center}
.l{font-size:6pt;color:#444;line-height:1.15}
.v{font-family:'Times New Roman',Times,serif;font-weight:bold;font-size:12pt;line-height:12pt;white-space:nowrap}
.sx{font-size:12pt;margin-top:1px;white-space:nowrap}.sx .p{font-size:7pt}.sx b{font-family:'Times New Roman',Times,serif;font-size:12pt}
.gap{height:12.5pt}.gap2{height:11pt}
.rs{font-weight:bold;color:#333;font-size:7pt}.rb{color:#555;font-size:6.5pt}.rd{font-size:7pt}
</style></head><body>${folhas}<script>
(function(){ /* celular: a folha cabe na largura da tela (so na tela; na impressao fica 100%) */
  function ajustar(){ var f=document.querySelector('.folha'); if(!f) return; document.body.style.zoom='';
    var z=Math.min(1,(window.innerWidth-8)/f.offsetWidth); if(z<1) document.body.style.zoom=z; }
  window.addEventListener('resize',ajustar); window.addEventListener('beforeprint',function(){document.body.style.zoom='';});
  window.addEventListener('afterprint',ajustar); ajustar();
})();
<\/script></body></html>`;
  }

  // ---------- utilidades para a tela ----------
  function normNome(t) {
    return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function nascBR(iso) { // 2018-05-19 -> 19/05/2018
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
    return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso || '');
  }

  // nomes iguais, ou abreviados ("SAMUEL FRANCA DOS S. NASCIMENTO" = "Samuel França dos Santos Nascimento"):
  // mesmo primeiro e último nome e as mesmas iniciais no meio
  const LIGA = new Set(['DA', 'DE', 'DO', 'DAS', 'DOS', 'E']);
  function mesmoNome(a, b) {
    const ta = normNome(a).split(' ').filter((w) => w && !LIGA.has(w));
    const tb = normNome(b).split(' ').filter((w) => w && !LIGA.has(w));
    if (!ta.length || !tb.length) return false;
    if (ta.join(' ') === tb.join(' ')) return true;
    if (ta.length !== tb.length || ta[0] !== tb[0] || ta[ta.length - 1] !== tb[tb.length - 1]) return false;
    for (let i = 1; i < ta.length - 1; i++) {
      const x = ta[i], y = tb[i];
      if (x === y) continue;
      if ((x.length === 1 && y[0] === x) || (y.length === 1 && x[0] === y)) continue;
      return false;
    }
    return true;
  }

  G.BPA = { CAB, PAC, POR_FOLHA, PROCEDIMENTO_PADRAO, valoresFolha, emFolhas, tamanhoLetra, documentXml, montarDocx, zipStore, lerZip, lerBpaXml, montarHTML, normNome, nascBR, mesmoNome };

  // =================== TELA (página Documentos) ===================
  if (typeof document === 'undefined') return;

  let dados = null;          // { config, registros, ordem }
  let timerSalvar = null;
  const $ = (id) => document.getElementById(id);
  const h = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const aviso = (m) => (typeof showToast === 'function' ? showToast(m) : alert(m));
  const CFG_CAMPOS = ['estabelecimento', 'cnes', 'cnsProf', 'cbo', 'equipe', 'nomeProf'];

  function carregarModelo() {
    if (G.BPA_MODELO) return Promise.resolve();
    return new Promise((ok, falha) => {
      const s = document.createElement('script');
      s.src = '/bpa-modelo.js?v=1';
      s.onload = () => (G.BPA_MODELO ? ok() : falha(new Error('molde não carregou')));
      s.onerror = () => falha(new Error('sem conexão para baixar o molde do BPA'));
      document.head.appendChild(s);
    });
  }

  async function lerNuvem() {
    const r = await psiDb(`dados_usuario?usuario_id=eq.${usuarioLogado.id}&select=dados`);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const rows = await r.json();
    return rows && rows[0] ? (rows[0].dados || {}) : null;
  }
  async function salvarAgora() {
    clearTimeout(timerSalvar); timerSalvar = null;
    if (!dados || typeof usuarioLogado === 'undefined' || !usuarioLogado) return;
    status('Salvando…');
    try {
      const d = await lerNuvem();
      if (!d) throw new Error('conta sem dados');
      d.bpa = dados;
      const r = await psiDb(`dados_usuario?usuario_id=eq.${usuarioLogado.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ dados: d }) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      status('Salvo na nuvem ✓ ' + new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }));
    } catch (e) {
      console.error(e);
      status('⚠️ Não foi possível salvar. Verifique a internet.', true);
    }
  }
  function salvarDepois() { status('Alterações não salvas…'); clearTimeout(timerSalvar); timerSalvar = setTimeout(salvarAgora, 1500); }
  function status(t, erro) { const el = $('bpa-salvo'); if (el) { el.textContent = t; el.style.color = erro ? 'var(--danger)' : 'var(--text3)'; } }
  G.addEventListener('beforeunload', (e) => { if (timerSalvar) { salvarAgora(); e.preventDefault(); e.returnValue = ''; } });

  // A lista do BPA é só dele: pacientes importados do Word ou cadastrados aqui.
  // Não tem ligação com os pacientes do PsiControl.
  function visiveis() { return dados.ordem.filter((ch) => dados.registros[ch]); }
  // versão anterior (20/12/2026) puxava os pacientes ativos da clínica do PsiControl:
  // tira os que entraram só por isso e desliga os que foram importados ou editados
  function desligarDoPsiControl() {
    const SO_AUTO = new Set(['pacienteId', 'nome', 'nasc', 'procedimento', 'incluir']);
    let mudou = false;
    Object.keys(dados.registros).forEach((ch) => {
      const r = dados.registros[ch];
      if (!r.pacienteId) return;
      mudou = true;
      const soAuto = Object.keys(r).every((k) => SO_AUTO.has(k) || !r[k]);
      if (soAuto) { delete dados.registros[ch]; return; }
      delete r.pacienteId;
    });
    if ('clinicaId' in dados.config) { delete dados.config.clinicaId; mudou = true; }
    dados.ordem = dados.ordem.filter((ch, i, a) => dados.registros[ch] && a.indexOf(ch) === i);
    return mudou;
  }
  // ---------- dias de atendimento: registros[ch].atendimentos = { 'AAAA-MM': [2, 10, 22] } ----------
  const hojeChave = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const mesTela = () => $('bpa-mes').value || hojeChave();
  const diasDe = (r, mes) => ((r.atendimentos && r.atendimentos[mes]) || []).slice().sort((a, b) => a - b);
  const textoDias = (dias) => dias.map((d) => String(d).padStart(2, '0')).join(', ');
  function alternarDia(r, mes, dia, ligar) {
    r.atendimentos = r.atendimentos || {};
    const lista = new Set(r.atendimentos[mes] || []);
    if (ligar === undefined) ligar = !lista.has(dia);
    if (ligar) lista.add(dia); else lista.delete(dia);
    if (lista.size) r.atendimentos[mes] = [...lista].sort((a, b) => a - b); else delete r.atendimentos[mes];
    return ligar;
  }
  function calendario(ch, r, mes) {
    const [ano, m] = mes.split('-').map(Number);
    const total = new Date(ano, m, 0).getDate(), inicio = new Date(ano, m - 1, 1).getDay();
    const marcados = new Set(diasDe(r, mes));
    const hoje = new Date(), ehMesAtual = hoje.getFullYear() === ano && hoje.getMonth() + 1 === m;
    let c = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'].map((d) => `<span class="bpa-sem">${d}</span>`).join('');
    for (let i = 0; i < inicio; i++) c += '<span></span>';
    for (let d = 1; d <= total; d++) {
      c += `<button type="button" class="bpa-dia${marcados.has(d) ? ' on' : ''}${ehMesAtual && d === hoje.getDate() ? ' hoje' : ''}" data-dia="${d}" data-ch="${h(ch)}">${d}</button>`;
    }
    return c;
  }
  // o que vai para o documento: a caixa DATA DO ATENDIMENTO recebe os dias marcados no mês escolhido
  function selecionados() {
    const mes = mesTela();
    return visiveis().map((ch) => dados.registros[ch]).filter((r) => r.incluir !== false)
      .map((r) => { const dias = diasDe(r, mes); return dias.length ? { ...r, dataAtendimento: textoDias(dias) } : r; });
  }
  function faltando(r) {
    const f = [];
    if (!r.cns) f.push('CNS');
    if (!r.sexo) f.push('sexo');
    if (!r.nasc) f.push('nascimento');
    if (!r.endereco) f.push('endereço');
    return f;
  }

  async function abrir() {
    const lista = $('bpa-lista');
    lista.innerHTML = '<p style="color:var(--text3);font-size:.88rem;">Carregando…</p>';
    try {
      const d = await lerNuvem();
      dados = (d && d.bpa) || {};
    } catch (e) {
      lista.innerHTML = '<p style="color:var(--danger);font-size:.88rem;">Não foi possível carregar os dados do BPA. Verifique a internet e abra de novo.</p>';
      dados = null;
      return;
    }
    dados.config = dados.config || {};
    dados.registros = dados.registros || {};
    dados.ordem = dados.ordem || [];
    const cfg = dados.config;
    if (!cfg.nomeProf && typeof perfilProfissional !== 'undefined' && perfilProfissional && perfilProfissional.nome) cfg.nomeProf = perfilProfissional.nome.toLocaleUpperCase('pt-BR');
    CFG_CAMPOS.forEach((k) => { $('bpa-cfg-' + k).value = cfg[k] || ''; });
    const mes = $('bpa-mes');
    if (!mes.value) { const d = new Date(); mes.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
    const mudou = desligarDoPsiControl();
    desenhar();
    status('');
    if (mudou) salvarAgora();
  }

  function desenhar() {
    if (!dados) return;
    const lista = $('bpa-lista');
    const abertos = new Set([...lista.querySelectorAll('details.bpa-pac[open]')].map((d) => d.dataset.ch));
    const mes = mesTela();
    const [anoM, numM] = mes.split('-');
    const chs = visiveis();
    const filtro = normNome($('bpa-busca').value);
    const sel = chs.filter((ch) => dados.registros[ch].incluir !== false).length;
    $('bpa-resumo').textContent = `${sel} de ${chs.length} paciente(s) marcados → ${Math.max(1, Math.ceil(sel / POR_FOLHA))} folha(s)`;
    if (!chs.length) {
      lista.innerHTML = '<p style="color:var(--text3);font-size:.88rem;line-height:1.6;">Nenhum paciente no BPA ainda. Importe um BPA do Word ou clique em <strong>+ Novo paciente</strong>.</p>';
      return;
    }
    lista.innerHTML = chs.map((ch, i) => {
      const r = dados.registros[ch];
      if (filtro && !normNome(r.nome).includes(filtro)) return '';
      const falta = faltando(r);
      const dias = diasDe(r, mes);
      const campos = PAC.filter(([k]) => k !== 'nome' && k !== 'dataAtendimento').map(([k, rot]) => {
        const largo = ['endereco', 'procedimento', 'cns'].includes(k) ? ' bpa-largo' : '';
        return `<div class="field${largo}"><label>${h(rot)}</label><input data-ch="${h(ch)}" data-k="${k}" value="${h(r[k] || '')}"${k === 'email' ? '' : ' style="text-transform:uppercase"'}></div>`;
      }).join('');
      return `<details class="bpa-pac${r.incluir === false ? ' fora' : ''}" data-ch="${h(ch)}"${abertos.has(ch) ? ' open' : ''}>
<summary>
  <input type="checkbox" class="bpa-incluir" data-ch="${h(ch)}" ${r.incluir === false ? '' : 'checked'} title="Incluir no BPA deste mês" onclick="event.stopPropagation()">
  <span class="bpa-nome">${h(r.nome || '(sem nome)')}</span>
  ${falta.length ? `<span class="bpa-falta">falta: ${h(falta.join(', '))}</span>` : '<span class="bpa-ok">completo</span>'}
  <span class="bpa-dias" title="Dias de atendimento em ${numM}/${anoM}">${dias.length ? '📅 ' + textoDias(dias) : '📅 sem atendimento'}</span>
  <span class="bpa-acoes">
    <button type="button" class="btn btn-primary btn-sm bpa-btn-hoje" data-hoje="${h(ch)}" title="Marcar atendimento de hoje">+ Hoje</button>
    <button type="button" class="btn btn-outline btn-sm" data-mover="-1" data-ch="${h(ch)}" ${i === 0 ? 'disabled' : ''} title="Subir">↑</button>
    <button type="button" class="btn btn-outline btn-sm" data-mover="1" data-ch="${h(ch)}" ${i === chs.length - 1 ? 'disabled' : ''} title="Descer">↓</button>
    <button type="button" class="btn btn-outline btn-sm" data-remover="${h(ch)}" title="Remover do BPA">✕</button>
  </span>
</summary>
<div class="bpa-campos">
  <div class="field bpa-largo"><label>Nome do paciente</label><input data-ch="${h(ch)}" data-k="nome" value="${h(r.nome || '')}" style="text-transform:uppercase"></div>
  <div class="field"><label>Sexo</label><select data-ch="${h(ch)}" data-k="sexo"><option value=""></option><option value="M"${r.sexo === 'M' ? ' selected' : ''}>Masculino</option><option value="F"${r.sexo === 'F' ? ' selected' : ''}>Feminino</option></select></div>
  <div class="field bpa-cal-box"><label>Dias de atendimento em ${numM}/${anoM} — clique para marcar ou desmarcar</label><div class="bpa-cal">${calendario(ch, r, mes)}</div></div>
  ${campos}
</div>
</details>`;
    }).join('');
  }

  function mudouCampo(el) {
    const ch = el.dataset.ch, k = el.dataset.k;
    const r = dados && dados.registros[ch];
    if (!r || !k) return;
    r[k] = k === 'email' || k === 'sexo' ? el.value.trim() : el.value.toLocaleUpperCase('pt-BR').trim();
    if (k === 'nome') { const s = el.closest('details').querySelector('.bpa-nome'); if (s) s.textContent = r.nome || '(sem nome)'; }
    const det = el.closest('details');
    const falta = faltando(r);
    const tag = det.querySelector('.bpa-falta,.bpa-ok');
    if (tag) { tag.className = falta.length ? 'bpa-falta' : 'bpa-ok'; tag.textContent = falta.length ? 'falta: ' + falta.join(', ') : 'completo'; }
    salvarDepois();
  }

  function ligarEventos() {
    const lista = $('bpa-lista');
    lista.addEventListener('change', (e) => {
      const el = e.target;
      if (el.classList.contains('bpa-incluir')) {
        dados.registros[el.dataset.ch].incluir = el.checked;
        el.closest('details').classList.toggle('fora', !el.checked);
        const chs = visiveis(), sel = chs.filter((ch) => dados.registros[ch].incluir !== false).length;
        $('bpa-resumo').textContent = `${sel} de ${chs.length} paciente(s) marcados → ${Math.max(1, Math.ceil(sel / POR_FOLHA))} folha(s)`;
        salvarDepois();
      } else if (el.dataset.k) mudouCampo(el);
    });
    lista.addEventListener('input', (e) => { if (e.target.dataset.k && e.target.tagName === 'INPUT') salvarDepois(); });
    lista.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      e.preventDefault();
      if (b.dataset.hoje) {
        const r = dados.registros[b.dataset.hoje], d = new Date(), mesHoje = hojeChave();
        const ja = diasDe(r, mesHoje).includes(d.getDate());
        if (ja) { aviso(`Hoje (${String(d.getDate()).padStart(2, '0')}/${mesHoje.slice(5)}) já estava marcado para ${r.nome}`); return; }
        alternarDia(r, mesHoje, d.getDate(), true);
        if (mesTela() !== mesHoje) $('bpa-mes').value = mesHoje;
        desenhar(); salvarDepois();
        aviso(`✅ Atendimento de ${String(d.getDate()).padStart(2, '0')}/${mesHoje.slice(5)} marcado para ${r.nome}`);
        return;
      }
      if (b.dataset.dia) {
        const r = dados.registros[b.dataset.ch];
        const ligou = alternarDia(r, mesTela(), Number(b.dataset.dia));
        b.classList.toggle('on', ligou);
        const dias = diasDe(r, mesTela());
        const tag = b.closest('details').querySelector('.bpa-dias');
        if (tag) tag.textContent = dias.length ? '📅 ' + textoDias(dias) : '📅 sem atendimento';
        salvarDepois();
        return;
      }
      if (b.dataset.mover) {
        const chs = visiveis(), i = chs.indexOf(b.dataset.ch), j = i + Number(b.dataset.mover);
        if (j < 0 || j >= chs.length) return;
        const a = dados.ordem.indexOf(chs[i]), c = dados.ordem.indexOf(chs[j]);
        [dados.ordem[a], dados.ordem[c]] = [dados.ordem[c], dados.ordem[a]];
        desenhar(); salvarDepois();
      } else if (b.dataset.remover) {
        const r = dados.registros[b.dataset.remover];
        if (!confirm(`Remover ${r.nome || 'este paciente'} do BPA?`)) return;
        delete dados.registros[b.dataset.remover];
        dados.ordem = dados.ordem.filter((x) => x !== b.dataset.remover);
        desenhar(); salvarDepois();
      }
    });
    CFG_CAMPOS.forEach((k) => $('bpa-cfg-' + k).addEventListener('change', (e) => {
      if (!dados) return;
      dados.config[k] = e.target.value.toLocaleUpperCase('pt-BR').trim();
      e.target.value = dados.config[k];
      salvarDepois();
    }));
    $('bpa-busca').addEventListener('input', desenhar);
    $('bpa-mes').addEventListener('change', desenhar);
    $('bpa-arquivo').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importar(f); });
  }

  function novaChave() { return 'a:' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function adicionarAvulso() {
    if (!dados) return;
    const nome = prompt('Nome do novo paciente do BPA:');
    if (!nome || !nome.trim()) return;
    const ch = novaChave();
    dados.registros[ch] = { nome: nome.toLocaleUpperCase('pt-BR').trim(), procedimento: PROCEDIMENTO_PADRAO, incluir: true };
    dados.ordem.push(ch);
    $('bpa-busca').value = '';
    desenhar();
    const det = document.querySelector(`details.bpa-pac[data-ch="${ch}"]`);
    if (det) { det.open = true; det.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    salvarDepois();
  }

  async function importar(arquivo) {
    if (!dados) return;
    let r;
    try {
      r = lerBpaXml(await lerZip(await arquivo.arrayBuffer()));
    } catch (e) { aviso('⚠️ Não consegui ler esse arquivo: ' + e.message); return; }
    if (!r.pacientes.length) { aviso('⚠️ Não encontrei pacientes nesse arquivo. Ele é um BPA-I?'); return; }
    if (!confirm(`Encontrei ${r.pacientes.length} paciente(s) em ${r.folhas} folha(s).\n\nImportar para o BPA? Quem já está na lista do BPA com o mesmo nome terá os dados atualizados pelos do arquivo.`)) return;
    const cfg = dados.config;
    CFG_CAMPOS.forEach((k) => { if (r.config[k]) cfg[k] = r.config[k]; });
    const importados = [];
    let atualizados = 0;
    r.pacientes.forEach((p) => {
      // mesmo paciente já cadastrado no BPA (nome igual ou abreviado): atualiza; senão, cria
      let ch = Object.keys(dados.registros).find((k) => !importados.includes(k) && mesmoNome(dados.registros[k].nome, p.nome));
      if (ch) atualizados++; else ch = novaChave();
      dados.registros[ch] = { ...(dados.registros[ch] || {}), ...p, incluir: true };
      importados.push(ch);
    });
    dados.ordem = [...importados, ...dados.ordem.filter((x) => !importados.includes(x))];
    CFG_CAMPOS.forEach((k) => { $('bpa-cfg-' + k).value = cfg[k] || ''; });
    desenhar();
    await salvarAgora();
    aviso(`✅ ${importados.length} paciente(s) importado(s)` + (atualizados ? ` (${atualizados} já estavam no BPA e foram atualizados)` : ''));
  }

  function configGeracao() {
    const [ano, mes] = ($('bpa-mes').value || '').split('-');
    return { ...dados.config, mesAno: mes && ano ? `${mes}/${ano}` : '' };
  }
  async function gerarWord() {
    if (!dados) return;
    const pacs = selecionados();
    if (!pacs.length && !confirm('Nenhum paciente marcado. Gerar uma folha em branco?')) return;
    try { await carregarModelo(); } catch (e) { aviso('⚠️ ' + e.message); return; }
    if (timerSalvar) salvarAgora();
    const cfg = configGeracao();
    const bytes = montarDocx(G.BPA_MODELO, cfg, pacs);
    const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `BPA-I ${(cfg.mesAno || '').replace('/', '-')} ${cfg.nomeProf || ''}`.trim().replace(/\s+/g, ' ') + '.docx';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    aviso(`📄 Word gerado: ${pacs.length} paciente(s), ${Math.max(1, Math.ceil(pacs.length / POR_FOLHA))} folha(s)`);
  }
  async function gerarPDF() {
    if (!dados) return;
    const pacs = selecionados();
    if (!pacs.length && !confirm('Nenhum paciente marcado. Gerar uma folha em branco?')) return;
    try { await carregarModelo(); } catch (e) { aviso('⚠️ ' + e.message); return; }
    if (timerSalvar) salvarAgora();
    const iframe = $('doc-modal-iframe'), modal = $('doc-modal');
    iframe.srcdoc = montarHTML(configGeracao(), pacs, G.BPA_MODELO.larguras);
    modal.classList.add('open');
  }
  function marcarTodos(v) {
    if (!dados) return;
    visiveis().forEach((ch) => { dados.registros[ch].incluir = v; });
    desenhar(); salvarDepois();
  }

  G.bpaAbrir = abrir;
  G.bpaGerarWord = gerarWord;
  G.bpaGerarPDF = gerarPDF;
  G.bpaAvulso = adicionarAvulso;
  G.bpaMarcarTodos = marcarTodos;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ligarEventos); else ligarEventos();
})(typeof window !== 'undefined' ? window : globalThis);

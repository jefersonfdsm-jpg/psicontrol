// Logo e dados do profissional no topo dos PDFs de resultado (escalas e CBCL).
// Usa os globais da pagina: usuarioLogado, psiState, perfilProfissional, psiDb, showToast, escH.
// LOGOS (logos embutidas das clinicas) vem de /logos.js, se carregado.
let plLogosUp = [];          // logos enviadas pelo usuario (nuvem: dados.logos_documentos, as mesmas dos Documentos)

function plCarregar(d){ plLogosUp = Array.isArray(d && d.logos_documentos) ? d.logos_documentos : []; }

function plEmbutida(nome){
  if (typeof LOGOS === 'undefined' || !nome) return null;
  return LOGOS[nome] || Object.values(LOGOS).find(l => l.nome === nome) || null;
}
function plLogoClinica(c){
  if (!c) return '';
  const emb = plEmbutida(c.nome);
  return c.logo || (emb && emb.img) || '';
}
function plLogos(){
  const lista = [], vistos = new Set();
  const add = (id, nome, img) => { if (!img || vistos.has(img)) return; vistos.add(img); lista.push({ id, nome, img }); };
  ((psiState && psiState.clinicas) || []).forEach(c => add('cli:' + c.id, c.nome || 'Clínica', plLogoClinica(c)));
  if (typeof LOGOS !== 'undefined') Object.entries(LOGOS).forEach(([k, l]) => add('emb:' + k, l.nome || k, l.img));
  plLogosUp.forEach(l => add('up:' + l.id, l.nome || 'Logo', l.img));
  return lista;
}

function plChave(){ return 'esc_logo_' + ((usuarioLogado && usuarioLogado.id) || ''); }
function plSel(){ try { const v = localStorage.getItem(plChave()); return v === null ? 'auto' : v; } catch (e) { return 'auto'; } }
function plSetSel(v){ try { localStorage.setItem(plChave(), v); } catch (e) {} }

function plLogoDoPaciente(ap){
  const pac = ((psiState && psiState.pacientes) || []).find(p => ap && p.id === ap.pacienteId);
  if (!pac || !pac.clinicaId) return '';
  const c = ((psiState && psiState.clinicas) || []).find(x => x.id === pac.clinicaId);
  return plLogoClinica(c);
}
function plLogoImg(ap){
  const sel = plSel();
  if (sel === '') return '';
  if (sel === 'auto') return plLogoDoPaciente(ap);
  const l = plLogos().find(x => x.id === sel);
  return l ? l.img : plLogoDoPaciente(ap);
}

function plProfLinha(){
  const p = perfilProfissional || {};
  return [p.registro, p.profissao, p.especializacao].filter(Boolean).map(escH).join(' · ');
}
function plCabecalho(ap){
  const p = perfilProfissional || {};
  const img = plLogoImg(ap);
  const linha = plProfLinha();
  if (!img && !p.nome) return '';
  const prof = `<div style="${img ? 'text-align:right;' : 'text-align:center;width:100%;'}font-family:Georgia,serif;">
      ${p.nome ? `<div style="font-size:14px;font-weight:bold;color:#17405C;">${escH(p.nome)}</div>` : ''}
      ${linha ? `<div style="font-size:10.5px;color:#4A6B82;margin-top:2px;">${linha}</div>` : ''}
    </div>`;
  return `<div class="pl-cab" style="display:flex;align-items:center;justify-content:space-between;gap:16px;border-bottom:2px solid #2E6E97;padding-bottom:10px;margin-bottom:16px;-webkit-print-color-adjust:exact;print-color-adjust:exact;">
    ${img ? `<img src="${img}" alt="" style="max-height:64px;max-width:170px;object-fit:contain;">` : ''}
    ${prof}
  </div>`;
}
// chamado logo depois de win.document.close() em cada gerarPdf...
function plAplicar(win, ap){
  try {
    const b = win && win.document && win.document.body;
    if (b && !b.querySelector('.pl-cab')) b.insertAdjacentHTML('afterbegin', plCabecalho(ap));
  } catch (e) { console.error(e); }
}
function plRodape(){
  const p = perfilProfissional || {};
  return escH([p.nome, p.registro, p.profissao, p.especializacao].filter(Boolean).join(' · '));
}

// ---------- escolha da logo antes de gerar o PDF ----------
let plAcao = null;
function plEstilos(){
  if (document.getElementById('pl-estilos')) return;
  const s = document.createElement('style'); s.id = 'pl-estilos';
  s.textContent = `
  #pl-modal{position:fixed;inset:0;background:rgba(23,64,92,.45);z-index:10000;display:flex;align-items:center;justify-content:center;padding:14px;}
  #pl-modal .pl-box{background:#fff;border-radius:14px;max-width:560px;width:100%;max-height:92vh;overflow:auto;padding:20px;box-shadow:0 10px 40px rgba(0,0,0,.25);color:#17405C;font-family:'DM Sans',sans-serif;}
  #pl-modal h3{font-family:'DM Serif Display',serif;font-size:1.15rem;margin-bottom:4px;}
  #pl-modal .pl-sub{font-size:.8rem;color:#5F7D93;margin-bottom:14px;}
  #pl-modal .pl-grade{display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:10px;}
  #pl-modal .pl-op{position:relative;border:2px solid #D2DFE8;border-radius:10px;padding:8px;min-height:92px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;cursor:pointer;font-size:.72rem;text-align:center;color:#4A6B82;background:#F2F7FA;}
  #pl-modal .pl-op img{max-width:96px;max-height:52px;object-fit:contain;}
  #pl-modal .pl-op.sel{border-color:#2E6E97;background:#e3eef6;color:#17405C;font-weight:600;}
  #pl-modal .pl-op .x{position:absolute;top:2px;right:6px;color:#B3261E;font-size:.85rem;}
  #pl-modal .pl-prof{margin-top:14px;font-size:.78rem;color:#4A6B82;background:#F2F7FA;border-radius:8px;padding:8px 10px;}
  #pl-modal .pl-btns{display:flex;gap:10px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap;}
  #pl-modal button{padding:9px 18px;border-radius:8px;border:1px solid #D2DFE8;background:#fff;color:#17405C;cursor:pointer;font-size:.88rem;}
  #pl-modal button.pl-ok{background:#2E6E97;color:#fff;border-color:#2E6E97;}`;
  document.head.appendChild(s);
}
function plRender(){
  const m = document.getElementById('pl-modal'); if (!m) return;
  const lista = plLogos(); let sel = plSel();
  if (sel && sel !== 'auto' && !lista.some(l => l.id === sel)) { sel = 'auto'; plSetSel(sel); }
  const op = (id, conteudo, extra) => `<div class="pl-op ${sel === id ? 'sel' : ''}" data-id="${escH(id)}" onclick="plEscolher(this.dataset.id)">${conteudo}${extra || ''}</div>`;
  const p = perfilProfissional || {};
  m.querySelector('.pl-grade').innerHTML =
    op('auto', '<span style="font-size:1.3rem">🏥</span>Automática<br>(clínica do paciente)') +
    op('', '<span style="font-size:1.3rem">⦸</span>Sem logo') +
    lista.map(l => op(l.id, `<img src="${l.img}" alt=""><span>${escH(l.nome.length > 26 ? l.nome.slice(0, 25) + '…' : l.nome)}</span>`,
      l.id.startsWith('up:') ? `<span class="x" data-id="${escH(l.id)}" onclick="event.stopPropagation();plRemover(this.dataset.id)" title="Remover">✕</span>` : '')).join('') +
    `<div class="pl-op" onclick="plEnviar()"><span style="font-size:1.4rem">＋</span>Enviar logo</div>`;
  m.querySelector('.pl-prof').innerHTML = p.nome
    ? `No topo do PDF: <b>${escH(p.nome)}</b>${plProfLinha() ? ' · ' + plProfLinha() : ''}`
    : 'Seus dados profissionais ainda não foram preenchidos.';
}
function plEscolher(id){ plSetSel(id); plRender(); }
function plFechar(){ const m = document.getElementById('pl-modal'); if (m) m.remove(); plAcao = null; }
function plGerar(){ const f = plAcao; plFechar(); if (f) f(); }
function plAbrir(acao){
  plEstilos(); plFechar(); plAcao = acao;
  const m = document.createElement('div'); m.id = 'pl-modal';
  m.innerHTML = `<div class="pl-box">
    <h3>Logo do relatório</h3>
    <div class="pl-sub">Escolha a logo que vai no topo do PDF. A escolha fica salva para os próximos.</div>
    <div class="pl-grade"></div>
    <div class="pl-prof"></div>
    <div class="pl-btns"><button onclick="plFechar()">Cancelar</button><button class="pl-ok" onclick="plGerar()">⬇ Gerar PDF</button></div>
  </div>`;
  m.addEventListener('click', e => { if (e.target === m) plFechar(); });
  document.body.appendChild(m);
  plRender();
}
// troca cada gerarPdf... da pagina por: abrir a escolha da logo -> gerar
function plEnvolver(nomes){
  nomes.forEach(n => {
    const f = window[n];
    if (typeof f !== 'function' || f._pl) return;
    const w = function(...a){ plAbrir(() => f.apply(this, a)); };
    w._pl = true; window[n] = w;
  });
}

// ---------- enviar / remover logo (mesma lista dos Documentos) ----------
async function plGravarLogos(){
  const r = await psiDb(`dados_usuario?usuario_id=eq.${usuarioLogado.id}&select=dados`);
  if (!r.ok) throw new Error('leitura');
  const rows = await r.json(); if (!rows || !rows.length) throw new Error('sem dados');
  const dados = rows[0].dados || {};
  dados.logos_documentos = plLogosUp;
  const w = await psiDb(`dados_usuario?usuario_id=eq.${usuarioLogado.id}`, { method: 'PATCH', headers: { 'Prefer': 'return=minimal' }, body: JSON.stringify({ dados }) });
  if (!w.ok) throw new Error('gravacao');
}
function plReduzirImagem(file){
  return new Promise((ok, erro) => {
    const fr = new FileReader();
    fr.onerror = () => erro(new Error('arquivo'));
    fr.onload = () => {
      const im = new Image();
      im.onerror = () => erro(new Error('imagem'));
      im.onload = () => {
        const max = 600, z = Math.min(1, max / Math.max(im.width, im.height));
        const c = document.createElement('canvas'); c.width = Math.round(im.width * z); c.height = Math.round(im.height * z);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        const png = c.toDataURL('image/png');
        ok(png.length < 350000 ? png : c.toDataURL('image/jpeg', 0.88));
      };
      im.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}
function plEnviar(){
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*';
  inp.onchange = async () => {
    const f = inp.files && inp.files[0]; if (!f) return;
    try {
      const img = await plReduzirImagem(f);
      const nome = (prompt('Nome desta logo:', f.name.replace(/\.[^.]+$/, '')) || '').trim() || 'Logo';
      const nova = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), nome, img };
      plLogosUp.push(nova);
      await plGravarLogos();
      plSetSel('up:' + nova.id); plRender();
      showToast('✅ Logo salva');
    } catch (e) { console.error(e); showToast('❌ Não foi possível salvar a logo'); }
  };
  inp.click();
}
async function plRemover(id){
  const l = plLogosUp.find(x => 'up:' + x.id === id); if (!l) return;
  if (!confirm(`Remover a logo "${l.nome}"?`)) return;
  const antes = plLogosUp.slice();
  plLogosUp = plLogosUp.filter(x => x !== l);
  try { await plGravarLogos(); plRender(); showToast('Logo removida'); }
  catch (e) { plLogosUp = antes; showToast('❌ Não foi possível remover'); }
}

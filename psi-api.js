// Acesso do PsiControl ao banco — usado por todas as paginas.
// O navegador nao fala mais direto com o Supabase: tudo passa pelo servidor
// do site (/api/...), que confere a sessao e so entrega os dados do proprio usuario.
(function () {
  var TOKEN = 'psi_token';
  var SESSOES = ['psi_sessao', 'psi_sessao_cbcl', 'psi_sessao_docs', 'psi_sessao_escalas'];

  function limparSessao() {
    try { SESSOES.concat([TOKEN]).forEach(function (k) { localStorage.removeItem(k); }); } catch (e) {}
    // copias antigas de Escalas/CBCL (de quando tudo era copiado no aparelho); mantem so o que nao chegou na nuvem
    try {
      Object.keys(localStorage).forEach(function (k) {
        if (!/^(escalas|cbcl)_/.test(k)) return;
        var v = null; try { v = JSON.parse(localStorage.getItem(k)); } catch (e) {}
        if (!v || !v.pendente) localStorage.removeItem(k);
      });
    } catch (e) {}
  }

  // sessoes antigas (de antes do fechamento do banco) nao tem token: pede login de novo
  try {
    var temSessao = SESSOES.some(function (k) { return localStorage.getItem(k); });
    if (temSessao && !localStorage.getItem(TOKEN)) limparSessao();
  } catch (e) {}

  window.psiToken = function () { try { return localStorage.getItem(TOKEN) || ''; } catch (e) { return ''; } };

  var avisado = false;
  window.psiSessaoExpirada = function () {
    limparSessao();
    if (avisado) return;
    avisado = true;
    alert('Sua sessão expirou. Entre novamente.');
    try { (window.top || window).location.reload(); } catch (e) { window.location.reload(); }
  };

  // mesmo formato do fetch que as paginas usavam com o Supabase
  window.psiDb = async function (path, opts) {
    opts = opts || {};
    var cab = Object.assign({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }, opts.headers || {});
    cab['X-Psi-Token'] = window.psiToken();
    var r = await fetch('/api/db/' + path, Object.assign({}, opts, { headers: cab }));
    if (r.status === 401) { window.psiSessaoExpirada(); throw new Error('Sessão expirada'); }
    return r;
  };

  // devolve {id, nome, email, isAdmin} ou lanca Error com a mensagem para mostrar
  window.psiLogin = async function (login, senha) {
    var r, j = {};
    try {
      r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: login, senha: senha }) });
      j = await r.json();
    } catch (e) { throw new Error('Erro de conexão. Verifique sua internet.'); }
    if (!r.ok) throw new Error(j.error || 'Não foi possível entrar.');
    localStorage.setItem(TOKEN, j.token);
    return j.usuario;
  };

  window.psiTrocarSenha = async function (atual, nova) {
    var r = await fetch('/api/senha', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Psi-Token': window.psiToken() }, body: JSON.stringify({ atual: atual, nova: nova }) });
    if (r.status === 401) { window.psiSessaoExpirada(); throw new Error('Sessão expirada'); }
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(j.error || 'Erro ao alterar senha');
  };

  window.psiSair = limparSessao;
})();

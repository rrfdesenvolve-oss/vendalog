/* =====================================================================
   PLACAR — dados no Firebase (Firestore), várias empresas no mesmo app.
   Cada empresa fica em empresas/{id}/... e só enxerga o que é dela.
   O dono entra com e-mail e senha; lojas e gerentes de loja, com senha de números.
   Os recursos de cada plano ficam em empresas/{id}.recursos (só o painel admin muda).
   ===================================================================== */
(function (raiz) {
  const SDK = 'https://www.gstatic.com/firebasejs/10.12.2/';
  const TZ = 'America/Sao_Paulo';
  const SAL = 'placar-2026';
  const RECURSOS_GRATIS = { lojasMax: 2, vendedores: false, gerenteLoja: false, historico: false, emailDiario: false };

  /* ---------- utilidades ---------- */
  const erro = c => { throw new Error(c); };
  const pad = n => String(n).padStart(2, '0');
  const diasDe = m => new Date(+m.slice(0, 4), +m.slice(5, 7), 0).getDate();
  const dnDe = d => Number(d.replace(/-/g, ''));
  function hojeSP(agora) {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(agora || new Date());
    const g = t => p.find(x => x.type === t).value;
    return g('year') + '-' + g('month') + '-' + g('day');
  }
  function horaSP() { return new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date()); }
  function quandoSP() { return new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date()).replace(',', ''); }
  async function hash() {
    const txt = Array.prototype.slice.call(arguments).join('|') + '|' + SAL;
    const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(txt));
    return Array.from(new Uint8Array(b)).map(x => x.toString(16).padStart(2, '0')).join('');
  }
  let EID = '';   // empresa em uso
  const chaveLoja = (id, pin) => hash(EID, 'loja', id, pin);
  const chaveGl = (id, s) => hash(EID, 'gl', id, s);
  const slugDe = nome => String(nome || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'empresa';
  const aleatorio = n => { const a = new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a).map(x => x.toString(16).padStart(2, '0')).join(''); };
  const pinNovo = () => String(1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000)).padStart(4, '0');
  const glNovo = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  const espera = ms => new Promise(r => setTimeout(r, ms));
  const valorOk = c => { c = Math.round(Number(c)); if (!(c >= 0 && c < 1e11)) erro('VALOR_INVALIDO'); return c; };
  function dadosOk(d) {
    if (typeof d === 'number') d = { tipo: 'fechamento', valor: d };
    d = d || {};
    const tipo = d.tipo === 'parcial' ? 'parcial' : 'fechamento';
    const o = { tipo, valor: valorOk(d.valor) };
    if (tipo === 'fechamento') {
      o.atend = Math.round(Number(d.atend)); o.qtd = Math.round(Number(d.qtd));
      if (!(o.atend >= 0 && o.atend < 100000) || !(o.qtd >= 0 && o.qtd < 100000)) erro('NUMEROS_INVALIDOS');
    }
    return o;
  }
  const negado = e => /permission|PERMISSION_DENIED|insufficient/i.test(String((e && (e.code || e.message)) || e));

  /* ---------- a camada de dados (recebe as funções do Firestore: F) ---------- */
  function criar(F, opts) {
    opts = opts || {};
    const db = F.db, uid = () => F.uid();
    const planilha = opts.planilha || (() => Promise.reject(new Error('REDE')));
    const agoraFn = opts.agora || (() => new Date());
    const hoje = () => hojeSP(agoraFn());
    const D = (...p) => F.doc(db, 'empresas', EID, ...p);
    const G = (...p) => F.doc(db, ...p);            // fora da empresa (sessões, slugs, donos)
    const COL = n => F.collection(db, 'empresas', EID, n);
    let EMP = null;                                  // dados da empresa: { nome, slug, plano, recursos }
    const REC = () => Object.assign({}, RECURSOS_GRATIS, (EMP && EMP.recursos) || {});

    // cache que se atualiza sozinho (onSnapshot): a atualização automática do app não gasta leituras
    const C = { pub: new Map(), lojas: new Map(), cotas: new Map(), vendas: new Map(), vv: new Map(), vend: new Map(), cfg: {}, estado: {}, emp: {} };
    let sess = null;        // { chave, papel, loja }
    let escuta = { chave: '', mes: '', subs: [], pronto: null };

    function pararEscuta() { escuta.subs.forEach(u => { try { u(); } catch (_) {} }); escuta = { chave: '', mes: '', subs: [], pronto: null }; }

    async function abrirSessao(chave, papel, codigoErro) {
      if (sess && sess.chave === chave) return sess;
      let c;
      if (!EID) erro('SEM_EMPRESA');
      try { c = await F.getDoc(D('chaves', chave)); } catch (e) { erro(codigoErro); }
      if (!c.exists()) erro(codigoErro);
      const x = c.data();
      if (papel && x.papel !== papel) erro(codigoErro);
      await F.setDoc(G('sessoes', uid()), { empresa: EID, chave, papel: x.papel, loja: Number(x.loja) || 0, em: F.agora() });
      pararEscuta();
      sess = { chave, papel: x.papel, loja: Number(x.loja) || 0 };
      return sess;
    }

    function ouvir(mes, codigoErro) {
      const k = sess.chave + '|' + mes;
      if (escuta.chave === k && escuta.pronto) return escuta.pronto;
      pararEscuta();
      escuta.chave = k; escuta.mes = mes;
      ['vendas', 'vv', 'vend', 'cotas', 'pub', 'lojas'].forEach(n => C[n] = new Map());
      const ger = sess.papel === 'ger', L = sess.loja;
      const alvos = [];
      const col = (nome, filtros) => filtros.length ? F.query(COL(nome), ...filtros) : COL(nome);
      const porLoja = ger ? [] : [F.where('loja', '==', L)];
      alvos.push(['pub', COL('lojasPub')]);
      alvos.push(['cotas', COL('cotas')]);
      alvos.push(['emp', G('empresas', EID)]);
      alvos.push(['vendas', col('vendas', porLoja.concat([F.where('mes', '==', mes)]))]);
      alvos.push(['vv', col('vv', porLoja.concat([F.where('mes', '==', mes)]))]);
      alvos.push(['vend', col('vendedores', porLoja)]);
      if (ger) { alvos.push(['lojas', COL('lojas')]); alvos.push(['cfg', D('config', 'geral')]); }
      alvos.push(['estado', D('publico', 'estado')]);
      const esc = escuta;
      esc.pronto = Promise.all(alvos.map(([nome, ref]) => new Promise((ok, falha) => {
        let primeiro = true;
        const u = F.onSnapshot(ref, snap => {
          if (nome === 'cfg' || nome === 'estado' || nome === 'emp') { C[nome] = snap.exists() ? snap.data() : {}; if (nome === 'emp') EMP = C.emp; }
          else { const m = new Map(); snap.forEach(d => m.set(d.id, d.data())); C[nome] = m; }
          if (primeiro) { primeiro = false; ok(); }
        }, e => {
          if (primeiro) { primeiro = false; falha(e); }
          if (escuta === esc) { escuta.pronto = null; escuta.chave = ''; }
        });
        esc.subs.push(u);
      }))).catch(e => { if (escuta === esc) pararEscuta(); sess = null; if (negado(e)) erro(codigoErro); throw new Error('REDE'); });
      return esc.pronto;
    }

    /* ---- montar as respostas no mesmo formato da planilha ---- */
    function cotaDe(id, mes) {
      let c = 0;
      Array.from(C.cotas.keys()).filter(m => m <= mes).sort().forEach(m => { const v = (C.cotas.get(m).c || {})[id]; if (v != null) c = v; });
      return c;
    }
    const vendDaLoja = id => Array.from(C.vend.values()).filter(v => v.loja === id).sort((a, b) => a.id - b.id);
    function pack(id, nome, mes, extra) {
      const o = Object.assign({ id, nome }, extra || {}, { cotas: { [mes]: cotaDe(id, mes) }, vendas: {}, parcial: {}, atend: {}, qtd: {}, vend: { lista: [], dias: {} } });
      C.vendas.forEach(r => {
        if (r.loja !== id || r.mes !== mes) return;
        if (r.v != null) o.vendas[r.dia] = r.v; if (r.p != null) o.parcial[r.dia] = r.p;
        if (r.a != null) o.atend[r.dia] = r.a; if (r.q != null) o.qtd[r.dia] = r.q;
      });
      o.vend.lista = vendDaLoja(id).map(v => ({ id: v.id, nome: v.nome, ativo: v.ativo !== false }));
      C.vv.forEach(r => { if (r.loja === id && r.mes === mes) (o.vend.dias[r.dia] = o.vend.dias[r.dia] || {})[r.vend] = { v: r.v, a: r.a, q: r.q }; });
      return o;
    }
    const nomeLoja = id => { const p = C.pub.get(String(id)) || C.lojas.get(String(id)); return p ? p.nome : ''; };
    const lojaAtiva = id => { const p = C.pub.get(String(id)); return !!p && p.ativa !== false; };
    function mesLimite(mes) {
      const atual = hoje().slice(0, 7), min = REC().historico && C.estado.mesMin && C.estado.mesMin < atual ? C.estado.mesMin : atual;
      mes = /^\d{4}-\d{2}$/.test(String(mes || '')) ? String(mes) : atual;
      if (mes > atual) mes = atual; if (mes < min) mes = min;
      return { mes, atual, min };
    }

    /* ---- gravar ---- */
    function linhaHist(quem, lojaId, dia, antes, depois) {
      return { em: F.agora(), quando: quandoSP(), quem, loja: lojaId, nome: nomeLoja(lojaId), dia: dia || '', antes: antes == null ? null : antes, depois: depois == null ? null : depois };
    }
    async function gravarVenda(lojaId, dia, dados, por, extraBatch) {
      const id = lojaId + '_' + dia, atual = C.vendas.get(id) || {};
      if (dados.soma) {
        let v = 0, a = 0, q = 0;
        C.vv.forEach(r => { if (r.loja === lojaId && r.dia === dia) { v += r.v || 0; a += r.a || 0; q += r.q || 0; } });
        (dados.novos || []).forEach(r => { v += r.v; a += r.a; q += r.q; });
        dados = { tipo: 'fechamento', valor: v, atend: a, qtd: q };
      }
      const parcial = dados.tipo === 'parcial';
      const antes = parcial ? atual.p : atual.v;
      const novo = { loja: lojaId, dia, mes: dia.slice(0, 7), dn: dnDe(dia), por, em: F.agora(), quando: quandoSP(),
        v: atual.v == null ? null : atual.v, p: atual.p == null ? null : atual.p, a: atual.a == null ? null : atual.a, q: atual.q == null ? null : atual.q };
      if (parcial) novo.p = dados.valor; else { novo.v = dados.valor; novo.a = dados.atend; novo.q = dados.qtd; }
      const b = F.batch(db);
      (extraBatch || []).forEach(op => op(b));
      b.set(D('vendas', id), novo);
      const quem = por + (parcial ? ' · parcial 17h' : ' · fechamento (' + dados.atend + ' atend., ' + dados.qtd + ' vendas)');
      b.set(D('historico', Date.now() + '_' + aleatorio(3)), linhaHist(quem, lojaId, dia, antes, dados.valor));
      await commit(b);
    }
    async function commit(b) { try { await b.commit(); } catch (e) { if (negado(e)) erro('SEM_PERMISSAO'); throw new Error('REDE'); } }
    async function gravarVend(lojaId, vid, dia, dados, por) {
      if (!REC().vendedores) erro('PLANO_VENDEDORES');
      const v = C.vend.get(String(vid));
      if (!v || v.loja !== lojaId) erro('VEND_INVALIDO');
      dados = dados || {};
      const valor = valorOk(dados.valor), a = Math.round(Number(dados.atend)), q = Math.round(Number(dados.qtd));
      if (!(a >= 0 && a < 100000) || !(q >= 0 && q < 100000)) erro('NUMEROS_INVALIDOS');
      const id = v.id + '_' + dia, outros = [];
      C.vv.forEach((r, k) => { if (k !== id && r.loja === lojaId && r.dia === dia) outros.push(r); });
      const reg = { loja: lojaId, vend: v.id, nome: v.nome, dia, mes: dia.slice(0, 7), dn: dnDe(dia), v: valor, a, q, por, em: F.agora(), quando: quandoSP() };
      // soma dos vendedores = os outros do dia + este (o cache ainda não tem este)
      let sv = valor, sa = a, sq = q; outros.forEach(r => { sv += r.v || 0; sa += r.a || 0; sq += r.q || 0; });
      await gravarVenda(lojaId, dia, { tipo: 'fechamento', valor: sv, atend: sa, qtd: sq }, por + ' · ' + v.nome, [b => b.set(D('vv', id), reg)]);
    }

    /* ---------------- LOJA ---------------- */
    async function apiListaLojas() {
      let s;
      if (!EID) erro('SEM_EMPRESA');
      try { s = await F.getDocs(COL('lojasPub')); } catch (e) { throw new Error('REDE'); }
      const out = []; s.forEach(d => { const x = d.data(); if (x.ativa !== false) out.push({ id: x.id, nome: x.nome }); });
      return out.sort((a, b) => a.id - b.id);
    }
    async function apiLojaEntrar(id, pin) {
      id = Number(id); pin = String(pin || '').replace(/\D/g, '');
      const k = await chaveLoja(id, pin);
      const c = await F.getDoc(D('chaves', k)).catch(() => erro('REDE'));
      if (!c.exists() || c.data().papel !== 'loja' || Number(c.data().loja) !== id) { await espera(800); erro('PIN_ERRADO'); }
      const p = await F.getDoc(D('lojasPub', String(id)));
      if (!p.exists() || p.data().ativa === false) erro('LOJA_INVALIDA');
      return { token: k, nome: p.data().nome };
    }
    async function apiLoja(token) {
      await abrirSessao(String(token || ''), 'loja', 'LINK_INVALIDO');
      const h = hoje(), mes = h.slice(0, 7);
      await ouvir(mes, 'LINK_INVALIDO');
      if (!lojaAtiva(sess.loja)) erro('LINK_INVALIDO');
      return { hoje: h, mes, mesAtual: mes, lojas: [pack(sess.loja, nomeLoja(sess.loja), mes)], empresa: empresaInfo(), recursos: REC() };
    }
    async function apiLojaLancar(token, dia, dados) {
      await apiLoja(token);
      dia = String(dia);
      if (dia !== hoje()) erro('DIA_INVALIDO');
      dados = dadosOk(dados);
      if (dados.tipo === 'fechamento') {
        if (vendDaLoja(sess.loja).some(v => v.ativo !== false)) erro('USE_VENDEDORES');
        const r = C.vendas.get(sess.loja + '_' + dia);
        if (!r || r.p == null) erro('SEM_PARCIAL');
      }
      await gravarVenda(sess.loja, dia, dados, 'Loja');
      return apiLoja(token);
    }
    async function apiLojaVend(token, vid, dia, dados) {
      await apiLoja(token);
      dia = String(dia);
      if (dia !== hoje()) erro('DIA_INVALIDO');
      const r = C.vendas.get(sess.loja + '_' + dia);
      if (!r || r.p == null) erro('SEM_PARCIAL');
      await gravarVend(sess.loja, Number(vid), dia, dados, 'Loja');
      return apiLoja(token);
    }

    /* ---------------- GERENTE DA LOJA ---------------- */
    async function apiGlEntrar(id, senha) {
      id = Number(id); senha = String(senha || '').replace(/\D/g, '');
      const ep = await F.getDoc(D('publico', 'info')).catch(() => null);
      if (ep && ep.exists() && !ep.data().gerenteLoja) erro('PLANO_GERENTE');
      const k = await chaveGl(id, senha);
      const c = await F.getDoc(D('chaves', k)).catch(() => erro('REDE'));
      if (!c.exists() || c.data().papel !== 'gl' || Number(c.data().loja) !== id) { await espera(800); erro('SENHA_GL'); }
      const p = await F.getDoc(D('lojasPub', String(id)));
      if (!p.exists() || p.data().ativa === false) erro('LOJA_INVALIDA');
      return { token: k, nome: p.data().nome };
    }
    async function apiGl(token, mes) {
      await abrirSessao(String(token || ''), 'gl', 'GL_INVALIDO');
      await ouvir(hoje().slice(0, 7), 'GL_INVALIDO');   // para saber o mês mínimo
      const lim = mesLimite(mes);
      await ouvir(lim.mes, 'GL_INVALIDO');
      if (!lojaAtiva(sess.loja)) erro('GL_INVALIDO');
      return { hoje: hoje(), mes: lim.mes, mesAtual: lim.atual, mesMin: lim.min, lojas: [pack(sess.loja, nomeLoja(sess.loja), lim.mes, { ativa: true })], agora: horaSP(), empresa: empresaInfo(), recursos: REC() };
    }
    async function apiGlLancar(token, dia, dados, mes) {
      await apiGl(token, mes);
      dia = String(dia);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia > hoje()) erro('DIA_INVALIDO');
      await gravarVenda(sess.loja, dia, dadosOk(dados), 'Gerente da loja');
      return apiGl(token, mes);
    }
    async function apiGlVend(token, vid, dia, dados, mes) {
      await apiGl(token, mes);
      dia = String(dia);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia > hoje()) erro('DIA_INVALIDO');
      if (dia.slice(0, 7) !== escuta.mes) await ouvir(dia.slice(0, 7), 'GL_INVALIDO');
      await gravarVend(sess.loja, Number(vid), dia, dados, 'Gerente da loja');
      return apiGl(token, mes);
    }
    async function apiGlEquipe(token, acao, vid, nome, mes) { await apiGl(token, mes); await equipe(sess.loja, acao, vid, nome); return apiGl(token, mes); }

    /* ---------------- EQUIPE ---------------- */
    async function equipe(lojaId, acao, vid, nome) {
      if (!REC().vendedores) erro('PLANO_VENDEDORES');
      nome = String(nome || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      const mesmos = vendDaLoja(lojaId);
      if (acao === 'add' || acao === 'nome') {
        if (!nome) erro('NOME_VAZIO');
        if (mesmos.some(v => v.nome.toLowerCase() === nome.toLowerCase() && v.id !== Number(vid))) erro('VEND_NOME_REPETIDO');
      }
      const b = F.batch(db);
      if (acao === 'add') {
        const id = Date.now();
        b.set(D('vendedores', String(id)), { id, loja: lojaId, nome, ativo: true });
        return commit(b);
      }
      const v = mesmos.find(x => x.id === Number(vid));
      if (!v) erro('VEND_INVALIDO');
      const ref = D('vendedores', String(v.id));
      if (acao === 'nome') b.set(ref, Object.assign({}, v, { nome }));
      else if (acao === 'desativar') b.set(ref, Object.assign({}, v, { ativo: false }));
      else if (acao === 'ativar') b.set(ref, Object.assign({}, v, { ativo: true }));
      else if (acao === 'excluir') {
        const s = await F.getDocs(F.query(COL('vv'), F.where('loja', '==', lojaId), F.where('vend', '==', v.id), F.limit(1))).catch(() => erro('REDE'));
        if (!s.empty) erro('VEND_COM_VENDAS');
        b.delete(ref);
      } else erro('ACAO_INVALIDA');
      return commit(b);
    }

    /* ---------------- GERÊNCIA ---------------- */
    async function entrarGer() {
      const u = F.usuario();
      if (!u || u.isAnonymous) erro('SENHA');
      if (sess && sess.papel === 'ger' && sess.uid === u.uid && sess.empresa === EID) return;
      const d = await F.getDoc(G('donos', u.uid)).catch(() => erro('REDE'));
      if (!d.exists()) erro('SEM_EMPRESA');
      if (EID !== d.data().e) { EID = d.data().e; pararEscuta(); }
      sess = { chave: 'dono:' + u.uid, papel: 'ger', loja: 0, uid: u.uid, empresa: EID };
    }
    async function apiGer(senha, mes) {
      await entrarGer(senha);
      await ouvir(escuta.mes || hoje().slice(0, 7), 'SENHA');
      const lim = mesLimite(mes);
      await ouvir(lim.mes, 'SENHA');
      const ls = Array.from(C.lojas.values()).sort((a, b) => a.id - b.id);
      if (REC().gerenteLoja !== pubGl) await sincronizarPublico();
      return {
        hoje: hoje(), mes: lim.mes, mesAtual: lim.atual, mesMin: lim.min,
        lojas: ls.map(l => pack(l.id, l.nome, lim.mes, { codigo: '', pin: l.pin || '', senhaGl: l.senhaGl || '', ativa: l.ativa !== false })),
        email: C.cfg.email || '', senhaPadrao: false, agora: horaSP(), empresa: empresaInfo(), recursos: REC()
      };
    }
    const lojaG = id => { const l = C.lojas.get(String(Number(id))); if (!l) erro('LOJA_INVALIDA'); return l; };
    async function apiGerLancar(senha, lojaId, dia, dados, mes) {
      await apiGer(senha, mes);
      dia = String(dia);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia > hoje()) erro('DIA_INVALIDO');
      lojaG(lojaId);
      if (dia.slice(0, 7) !== escuta.mes) await ouvir(dia.slice(0, 7), 'SENHA');
      await gravarVenda(Number(lojaId), dia, dadosOk(dados), 'Gerência');
      return apiGer(senha, mes);
    }
    async function apiGerVend(senha, lojaId, vid, dia, dados, mes) {
      await apiGer(senha, mes);
      dia = String(dia);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia > hoje()) erro('DIA_INVALIDO');
      if (dia.slice(0, 7) !== escuta.mes) await ouvir(dia.slice(0, 7), 'SENHA');
      await gravarVend(Number(lojaId), Number(vid), dia, dados, 'Gerência');
      return apiGer(senha, mes);
    }
    async function apiGerEquipe(senha, lojaId, acao, vid, nome, mes) { await apiGer(senha, mes); lojaG(lojaId); await equipe(Number(lojaId), acao, vid, nome); return apiGer(senha, mes); }
    async function apiGerSalvar(senha, mes, itens) {
      await apiGer(senha, mes);
      mes = String(mes);
      if (!/^\d{4}-\d{2}$/.test(mes)) erro('MES_INVALIDO');
      const b = F.batch(db), novas = Object.assign({}, (C.cotas.get(mes) || {}).c || {});
      let mudouCota = false;
      (itens || []).forEach(it => {
        const id = Number(it.id), l = C.lojas.get(String(id)); if (!l) return;
        const nome = String(it.nome || '').trim().slice(0, 60), cota = Math.round(Number(it.cota));
        if (nome && nome !== l.nome) { b.set(D('lojas', String(id)), Object.assign({}, l, { nome })); b.set(D('lojasPub', String(id)), { id, nome, ativa: l.ativa !== false }); }
        if (cota >= 0) { novas[id] = cota; mudouCota = true; }
      });
      if (mudouCota) b.set(D('cotas', mes), { mes, c: novas });
      await commit(b);
      return apiGer(senha, mes);
    }
    async function apiGerCotas(senha, mes) {
      await apiGer(senha, '');
      mes = String(mes);
      if (!/^\d{4}-\d{2}$/.test(mes)) erro('MES_INVALIDO');
      const o = {};
      C.lojas.forEach(l => { const ms = Array.from(C.cotas.keys()).filter(m => m <= mes).sort(); let v = null; ms.forEach(m => { const x = (C.cotas.get(m).c || {})[l.id]; if (x != null) v = x; }); if (v != null) o[l.id] = v; });
      return { mes, cotas: o };
    }
    async function apiGerAddLoja(senha, nome, cents, mes) {
      await apiGer(senha, mes);
      nome = String(nome || '').trim().slice(0, 60);
      if (!nome) erro('NOME_VAZIO');
      const id = Array.from(C.lojas.values()).reduce((m, l) => Math.max(m, l.id), 0) + 1;
      if (id > REC().lojasMax) erro('PLANO_LOJAS');
      const pin = pinNovo(), gl = glNovo(), kl = await chaveLoja(id, pin), kg = await chaveGl(id, gl);
      const b = F.batch(db);
      b.set(D('lojas', String(id)), { id, nome, ativa: true, pin, senhaGl: gl, chaves: { loja: [kl], gl: [kg] } });
      b.set(D('lojasPub', String(id)), { id, nome, ativa: true });
      b.set(D('chaves', kl), { papel: 'loja', loja: id });
      if (REC().gerenteLoja) b.set(D('chaves', kg), { papel: 'gl', loja: id });
      await commit(b);
      await espera(0);
      const c = Math.round(Number(cents));
      if (c > 0) return apiGerSalvar(senha, String(mes), [{ id, nome, cota: c }]);
      return apiGer(senha, mes);
    }
    async function apiGerAtivar(senha, lojaId, ativa, mes) {
      await apiGer(senha, mes);
      const l = lojaG(lojaId), b = F.batch(db);
      b.set(D('lojas', String(l.id)), Object.assign({}, l, { ativa: !!ativa }));
      b.set(D('lojasPub', String(l.id)), { id: l.id, nome: l.nome, ativa: !!ativa });
      await commit(b);
      return apiGer(senha, mes);
    }
    async function apiGerApagarVenda(senha, lojaId, dia, mes) {
      await apiGer(senha, mes);
      lojaId = Number(lojaId); dia = String(dia);
      if (dia.slice(0, 7) !== escuta.mes) await ouvir(dia.slice(0, 7), 'SENHA');
      const r = C.vendas.get(lojaId + '_' + dia), b = F.batch(db);
      b.delete(D('vendas', lojaId + '_' + dia));
      C.vv.forEach((x, k) => { if (x.loja === lojaId && x.dia === dia) b.delete(D('vv', k)); });
      b.set(D('historico', Date.now() + '_' + aleatorio(3)), linhaHist('Gerência (apagou)', lojaId, dia, r ? r.v : null, null));
      await commit(b);
      return apiGer(senha, mes);
    }
    async function apagarTudo(colecao, lojaId) {
      const s = await F.getDocs(F.query(COL(colecao), F.where('loja', '==', lojaId))).catch(() => erro('REDE'));
      const ids = []; s.forEach(d => ids.push(d.id));
      for (let i = 0; i < ids.length; i += 400) { const b = F.batch(db); ids.slice(i, i + 400).forEach(id => b.delete(D(colecao, id))); await commit(b); }
      return ids.length;
    }
    async function apiGerExcluirLoja(senha, lojaId, mes) {
      await apiGer(senha, mes);
      const l = lojaG(lojaId), id = l.id;
      const n = await apagarTudo('vendas', id);
      await apagarTudo('vv', id);
      await apagarTudo('vendedores', id);
      const b = F.batch(db);
      C.cotas.forEach((x, m) => { if (x.c && x.c[id] != null) { const c = Object.assign({}, x.c); delete c[id]; b.set(D('cotas', m), { mes: m, c }); } });
      ((l.chaves || {}).loja || []).concat((l.chaves || {}).gl || []).forEach(k => b.delete(D('chaves', k)));
      b.delete(D('lojas', String(id)));
      b.delete(D('lojasPub', String(id)));
      b.set(D('historico', Date.now() + '_' + aleatorio(3)), linhaHist('Gerência (excluiu a loja e ' + n + ' vendas)', id, '', null, null));
      await commit(b);
      return apiGer(senha, mes);
    }
    async function trocarChave(l, tipo, nova) {
      const k = tipo === 'loja' ? await chaveLoja(l.id, nova) : await chaveGl(l.id, nova);
      const velhas = ((l.chaves || {})[tipo] || []).filter(x => x !== k);
      const b = F.batch(db);
      b.set(D('chaves', k), { papel: tipo, loja: l.id });
      velhas.forEach(x => b.delete(D('chaves', x)));
      const chaves = Object.assign({ loja: [], gl: [] }, l.chaves || {}, { [tipo]: [k] });
      b.set(D('lojas', String(l.id)), Object.assign({}, l, tipo === 'loja' ? { pin: nova } : { senhaGl: nova }, { chaves }));
      await commit(b);
    }
    async function apiGerSenhaLoja(senha, lojaId, pin, mes) {
      await apiGer(senha, mes);
      pin = String(pin || '').replace(/\D/g, '');
      if (pin && pin.length !== 4) erro('PIN_FORMATO');
      await trocarChave(lojaG(lojaId), 'loja', pin || pinNovo());
      return apiGer(senha, mes);
    }
    async function apiGerSenhaGl(senha, lojaId, nova, mes) {
      await apiGer(senha, mes);
      if (!REC().gerenteLoja) erro('PLANO_GERENTE');
      nova = String(nova || '').replace(/\D/g, '');
      if (nova && nova.length !== 6) erro('SENHA_GL_FORMATO');
      await trocarChave(lojaG(lojaId), 'gl', nova || glNovo());
      return apiGer(senha, mes);
    }
    async function apiGerAjustes(senha, email, nova) {
      await apiGer(senha, '');
      email = String(email || '').trim();
      if (email) {
        const lista = email.split(/[;,\s]+/).filter(Boolean);
        if (!lista.length || lista.some(e => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))) erro('EMAIL_INVALIDO');
        const b = F.batch(db); b.set(D('config', 'geral'), Object.assign({}, C.cfg, { email: lista.join('; ') })); await commit(b);
      }
      if (nova) {
        if (String(nova).length < 6) erro('SENHA_CURTA6');
        try { await F.trocarSenha(String(nova)); } catch (e) { erro(/recent/i.test(String(e && (e.code || e.message))) ? 'ENTRE_DE_NOVO' : 'REDE'); }
      }
      return true;
    }
    async function apiGerTesteResumo() { erro('EM_BREVE'); }

    /* ---------------- CONTA DA EMPRESA ---------------- */
    function empresaInfo() {
      const e = EMP || {};
      return { id: EID, nome: e.nome || '', slug: e.slug || '', plano: e.plano || 'gratis', validade: e.validade || '' };
    }
    // abre a empresa pelo código do link (?e=codigo); devolve o nome
    async function usarEmpresa(slug) {
      slug = String(slug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (!slug) erro('SEM_EMPRESA');
      const s = await F.getDoc(G('slugs', slug)).catch(() => erro('REDE'));
      if (!s.exists()) erro('EMPRESA_NAO_EXISTE');
      if (EID !== s.data().e) { EID = s.data().e; sess = null; pararEscuta(); }
      const i = await F.getDoc(D('publico', 'info')).catch(() => null);
      const info = i && i.exists() ? i.data() : {};
      return { id: EID, slug, nome: info.nome || '', gerenteLoja: !!info.gerenteLoja };
    }
    async function apiCriarConta(nomeEmpresa, email, senha) {
      nomeEmpresa = String(nomeEmpresa || '').trim().slice(0, 60);
      if (!nomeEmpresa) erro('NOME_EMPRESA_VAZIO');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim())) erro('EMAIL_INVALIDO');
      if (String(senha || '').length < 6) erro('SENHA_CURTA6');
      const u = await F.criarUsuario(String(email).trim(), String(senha));
      EID = 'e' + Date.now().toString(36) + aleatorio(3);
      let slug = slugDe(nomeEmpresa);
      const livre = await F.getDoc(G('slugs', slug)).catch(() => null);
      if (livre && livre.exists()) slug = slug.slice(0, 19) + '-' + aleatorio(2);
      const atual = hoje().slice(0, 7), pin = pinNovo(), gl = glNovo();
      const kl = await chaveLoja(1, pin), kg = await chaveGl(1, gl);
      let b = F.batch(db);
      b.set(G('empresas', EID), { nome: nomeEmpresa, slug, dono: u.uid, email: String(email).trim(), plano: 'gratis', recursos: Object.assign({}, RECURSOS_GRATIS), criado: F.agora() });
      b.set(G('slugs', slug), { e: EID, dono: u.uid });
      b.set(G('donos', u.uid), { e: EID });
      await commit(b);
      b = F.batch(db);
      b.set(D('publico', 'info'), { nome: nomeEmpresa, gerenteLoja: false });
      b.set(D('publico', 'estado'), { mesMin: atual });
      b.set(D('config', 'geral'), { email: String(email).trim() });
      b.set(D('lojas', '1'), { id: 1, nome: 'Loja 1', ativa: true, pin, senhaGl: gl, chaves: { loja: [kl], gl: [kg] } });
      b.set(D('lojasPub', '1'), { id: 1, nome: 'Loja 1', ativa: true });
      b.set(D('chaves', kl), { papel: 'loja', loja: 1 });
      await commit(b);
      sess = null; pararEscuta();
      return { slug, nome: nomeEmpresa };
    }
    async function apiDonoEntrar(email, senha) {
      try { await F.entrarEmail(String(email || '').trim(), String(senha || '')); }
      catch (e) { await espera(600); erro(/network/i.test(String(e && (e.code || e.message))) ? 'REDE' : 'LOGIN_ERRADO'); }
      sess = null; pararEscuta();
      await entrarGer();
      const e = await F.getDoc(G('empresas', EID)).catch(() => erro('REDE'));
      EMP = e.data();
      return { slug: EMP.slug, nome: EMP.nome };
    }
    async function apiDonoSair() { sess = null; pararEscuta(); await F.sair(); }
    async function apiEsqueciSenha(email) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim())) erro('EMAIL_INVALIDO');
      try { await F.recuperarSenha(String(email).trim()); } catch (e) { /* não diz se o e-mail existe */ }
      return true;
    }
    const donoLogado = () => { const u = F.usuario(); return !!u && !u.isAnonymous; };
    // o painel do dono atualiza o nome público e a liberação do gerente da loja
    let pubGl = null;
    async function sincronizarPublico() {
      if (!EMP) return;
      const gl = !!REC().gerenteLoja;
      const b = F.batch(db);
      b.set(D('publico', 'info'), { nome: EMP.nome || '', gerenteLoja: gl });
      // ao liberar o gerente da loja, as senhas de 6 números de cada loja passam a valer
      if (gl) for (const l of C.lojas.values()) {
        if (!l.senhaGl) continue;
        const k = await chaveGl(l.id, l.senhaGl);
        b.set(D('chaves', k), { papel: 'gl', loja: l.id });
      }
      try { await b.commit(); pubGl = gl; } catch (_) {}
    }

    return {
      api: { apiListaLojas, apiLojaEntrar, apiLoja, apiLojaLancar, apiLojaVend, apiGlEntrar, apiGl, apiGlLancar, apiGlVend, apiGlEquipe,
        apiGer, apiGerLancar, apiGerVend, apiGerEquipe, apiGerSalvar, apiGerCotas, apiGerAddLoja, apiGerAtivar, apiGerApagarVenda,
        apiGerExcluirLoja, apiGerSenhaLoja, apiGerSenhaGl, apiGerAjustes, apiGerTesteResumo,
        apiCriarConta, apiDonoEntrar, apiDonoSair, apiEsqueciSenha },
      usarEmpresa, donoLogado, sincronizarPublico, empresaInfo, recursos: REC, _C: C, _sess: () => sess, _eid: () => EID
    };
  }

  /* ---------- ligar o Firebase de verdade (SDK do Google) ---------- */
  async function iniciar(cfg, planilha) {
    const [appM, authM, fsM] = await Promise.all([
      import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-firestore.js')
    ]);
    const app = appM.initializeApp(cfg);
    let db;
    try { db = fsM.initializeFirestore(app, { localCache: fsM.persistentLocalCache({ tabManager: fsM.persistentMultipleTabManager() }) }); }
    catch (_) { db = fsM.getFirestore(app); }
    const auth = authM.getAuth(app);
    await new Promise(r => { const u = authM.onAuthStateChanged(auth, () => { u(); r(); }); });
    if (!auth.currentUser) await authM.signInAnonymously(auth);
    const F = {
      db, uid: () => auth.currentUser.uid, doc: fsM.doc, getDoc: fsM.getDoc, getDocs: fsM.getDocs, setDoc: fsM.setDoc,
      collection: fsM.collection, query: fsM.query, where: fsM.where, limit: fsM.limit, onSnapshot: fsM.onSnapshot,
      batch: fsM.writeBatch, agora: fsM.serverTimestamp,
      usuario: () => auth.currentUser,
      criarUsuario: async (e, s) => {
        const u = auth.currentUser;
        try {
          const nu = (u && u.isAnonymous) ? (await authM.linkWithCredential(u, authM.EmailAuthProvider.credential(e, s))).user
            : (await authM.createUserWithEmailAndPassword(auth, e, s)).user;
          await nu.getIdToken(true);
          return nu;
        } catch (er) {
          const c = String(er && er.code || '');
          if (/email-already-in-use|credential-already-in-use/.test(c)) erro('EMAIL_JA_USADO');
          if (/weak-password/.test(c)) erro('SENHA_CURTA6');
          if (/invalid-email/.test(c)) erro('EMAIL_INVALIDO');
          throw new Error('REDE');
        }
      },
      entrarEmail: (e, s) => authM.signInWithEmailAndPassword(auth, e, s),
      sair: async () => { await authM.signOut(auth); await authM.signInAnonymously(auth); },
      trocarSenha: s => authM.updatePassword(auth.currentUser, s),
      recuperarSenha: e => authM.sendPasswordResetEmail(auth, e)
    };
    return criar(F, { planilha });
  }

  raiz.PLACAR_DB = { criar, iniciar, hojeSP, hash, RECURSOS_GRATIS };
})(typeof window !== 'undefined' ? window : globalThis);

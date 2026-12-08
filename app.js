'use strict';

/* =====================================================================
   Coletor Gôndola — versão web (PWA)
   Mesmo CSV e mesmas regras do app Android, para usar o mesmo SQL.
   ===================================================================== */

const $ = (s) => document.querySelector(s);

// ------------------------------------------------------------ preferências
const LS = {
  get(k, d) {
    try { const v = localStorage.getItem('cg_' + k); return v === null ? d : JSON.parse(v); }
    catch { return d; }
  },
  set(k, v) { try { localStorage.setItem('cg_' + k, JSON.stringify(v)); } catch { /* sem storage */ } },
};
const cfg = () => ({
  operador: LS.get('operador', ''),
  setor: LS.get('setor', ''),
  filial: LS.get('filial', ''),
  pesavel: LS.get('pesavel', true),
  digitos: LS.get('digitos', 4),
  leitorFisico: LS.get('leitorFisico', false),
  bipe: LS.get('bipe', true),
  vibrar: LS.get('vibrar', true),
});

function agora() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
const hora = (dh) => (dh || '').split(' ')[1] || '';

// ------------------------------------------------------------ código de barras
const Barcode = {
  limpar: (s) => String(s || '').replace(/[\s\u0000-\u001f\u007f]/g, ''),
  normalizar: (c) => (/^\d+$/.test(c) ? (c.replace(/^0+/, '') || '0') : c.toUpperCase()),
  /** EAN-13 de balança: 2 + código (4-6 díg.) + preço/peso + DV */
  analisar(c, tratarPesavel, digitos) {
    const dig = Math.min(6, Math.max(4, digitos | 0));
    if (tratarPesavel && /^2\d{12}$/.test(c)) {
      const cod = this.normalizar(c.substr(1, dig));
      return { ean: c, chave: 'BAL:' + cod, pesavel: true, codigoBalanca: cod };
    }
    return { ean: c, chave: this.normalizar(c), pesavel: false, codigoBalanca: null };
  },
};

// ------------------------------------------------------------ IndexedDB
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('coletor-gondola', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('contagem', { keyPath: 'id', autoIncrement: true });
        const l = d.createObjectStore('leitura', { keyPath: 'id', autoIncrement: true });
        l.createIndex('contagem', 'contagemId');
        l.createIndex('contagem_chave', ['contagemId', 'chave'], { unique: true });
        const p = d.createObjectStore('produto', { keyPath: 'ean' });
        p.createIndex('codprod', 'codprod');
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  store(nome, modo = 'readonly') { return this.db.transaction(nome, modo).objectStore(nome); },
  req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },

  async contagemAberta() {
    const todas = await this.req(this.store('contagem').getAll());
    const aberta = todas.filter((c) => c.status === 'ABERTA').sort((a, b) => b.id - a.id)[0];
    if (aberta) return aberta.id;
    return this.req(this.store('contagem', 'readwrite').add({ inicio: agora(), status: 'ABERTA' }));
  },
  async finalizar(id, arquivo) {
    const c = await this.req(this.store('contagem').get(id));
    Object.assign(c, { fim: agora(), status: 'FINALIZADA', arquivo });
    await this.req(this.store('contagem', 'readwrite').put(c));
  },
  /** Grava se a chave ainda não foi lida nesta contagem; senão devolve a leitura existente. */
  registrar(dados) {
    return new Promise((res, rej) => {
      const st = this.store('leitura', 'readwrite');
      const g = st.index('contagem_chave').get([dados.contagemId, dados.chave]);
      g.onerror = () => rej(g.error);
      g.onsuccess = () => {
        if (g.result) { res({ dup: true, leitura: g.result }); return; }
        const a = st.add(dados);
        a.onsuccess = () => { dados.id = a.result; res({ dup: false, leitura: dados }); };
        a.onerror = () => rej(a.error);
      };
    });
  },
  leituras(contagemId) { return this.req(this.store('leitura').index('contagem').getAll(contagemId)); },
  remover(id) { return this.req(this.store('leitura', 'readwrite').delete(id)); },
  async setores() {
    const todas = await this.req(this.store('leitura').getAll());
    const ult = new Map();
    for (const l of todas) ult.set(l.setor, l.id);
    return [...ult.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]).slice(0, 100);
  },
  totalProdutos() { return this.req(this.store('produto').count()); },
  async buscarProduto(info) {
    if (info.pesavel) {
      const p = await this.req(this.store('produto').get(info.codigoBalanca));
      if (p) return p;
      return (await this.req(this.store('produto').index('codprod').get(info.codigoBalanca))) || null;
    }
    return (await this.req(this.store('produto').get(info.chave))) || null;
  },
  substituirProdutos(lista) {
    return new Promise((res, rej) => {
      const tx = this.db.transaction('produto', 'readwrite');
      const st = tx.objectStore('produto');
      st.clear();
      for (const p of lista) st.put(p);
      tx.oncomplete = () => res(lista.length);
      tx.onerror = () => rej(tx.error);
    });
  },
};

// ------------------------------------------------------------ CSV
const Csv = {
  CABECALHO: ['FILIAL', 'CONTAGEM', 'EAN', 'CHAVE', 'PESAVEL', 'SETOR', 'OPERADOR', 'DATA_HORA',
    'CODPROD', 'DESCRICAO', 'ESTOQUE_CATALOGO', 'DESCONHECIDO', 'ORIGEM', 'DEPARTAMENTO', 'SECAO'],
  campo(s) {
    s = s == null ? '' : String(s);
    return /[;"\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  },
  num(d) { return d == null ? '' : (Number.isInteger(d) ? String(d) : String(d)); },
  gerar(leituras) {
    const linhas = [this.CABECALHO.join(';')];
    for (const l of leituras) {
      linhas.push([l.filial, l.contagemId, l.ean, l.chave, l.pesavel ? 'S' : 'N', l.setor, l.operador,
        l.dataHora, l.codprod || '', l.descricao || '', this.num(l.estoque), l.desconhecido ? 'S' : 'N', l.origem,
        l.departamento || '', l.secao || '']
        .map((x) => this.campo(x)).join(';'));
    }
    return linhas.join('\r\n') + '\r\n';
  },
  decodificar(buf) {
    let b = new Uint8Array(buf);
    if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) b = b.subarray(3);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
    catch { return new TextDecoder('windows-1252').decode(b); }
  },
  numero(s) {
    const t = (s || '').trim();
    if (!t) return null;
    const n = Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t);
    return Number.isFinite(n) ? n : null;
  },
  dividir(linha, sep) {
    const out = []; let sb = ''; let aspas = false;
    for (let i = 0; i < linha.length; i++) {
      const ch = linha[i];
      if (aspas && ch === '"' && linha[i + 1] === '"') { sb += '"'; i++; }
      else if (ch === '"') aspas = !aspas;
      else if (ch === sep && !aspas) { out.push(sb); sb = ''; }
      else sb += ch;
    }
    out.push(sb);
    return out;
  },
  importar(texto) {
    const linhas = texto.split(/\r?\n/).filter((l) => l.trim());
    if (!linhas.length) return { produtos: [], ignoradas: 0 };
    const sep = [';', '\t', ','].sort((a, b) => linhas[0].split(b).length - linhas[0].split(a).length)[0];
    const cab = this.dividir(linhas[0], sep).map((s) => s.trim().toUpperCase());
    const idx = (...n) => cab.findIndex((c) => n.includes(c));
    let iEan = idx('EAN', 'CODAUXILIAR', 'CODBARRAS', 'COD_BARRAS', 'CODIGO_BARRAS', 'GTIN');
    let iCod = idx('CODPROD', 'COD_PROD', 'CODIGO', 'COD');
    let iDesc = idx('DESCRICAO', 'DESCRIÇÃO', 'PRODUTO', 'NOME');
    let iEst = idx('ESTOQUE', 'QTESTGER', 'QTEST', 'DISPONIVEL', 'QT_ESTOQUE', 'SALDO');
    const iDep = idx('DEPARTAMENTO', 'DEPTO');
    const iSec = idx('SECAO', 'SEÇÃO', 'SUBDEPARTAMENTO');
    const temCab = iEan >= 0;
    if (!temCab) { iEan = 0; iCod = 1; iDesc = 2; iEst = 3; }
    const produtos = []; let ignoradas = 0;
    for (const linha of temCab ? linhas.slice(1) : linhas) {
      const c = this.dividir(linha, sep);
      const ean = Barcode.limpar(c[iEan] || '');
      if (!ean) { ignoradas++; continue; }
      const cod = (c[iCod] || '').trim();
      produtos.push({
        ean: Barcode.normalizar(ean),
        codprod: cod ? Barcode.normalizar(cod) : null,
        descricao: (c[iDesc] || '').trim() || null,
        estoque: iEst >= 0 ? this.numero(c[iEst]) : null,
        departamento: iDep >= 0 ? ((c[iDep] || '').trim() || null) : null,
        secao: iSec >= 0 ? ((c[iSec] || '').trim() || null) : null,
      });
    }
    return { produtos, ignoradas };
  },
};

// ------------------------------------------------------------ som / vibração
const Som = {
  ctx: null,
  destravar() {
    try {
      if (!this.ctx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) this.ctx = new AC(); }
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    } catch { /* sem áudio */ }
  },
  tom(freqs, dur) {
    if (!cfg().bipe || !this.ctx) return;
    let t = this.ctx.currentTime;
    for (const f of freqs) {
      const o = this.ctx.createOscillator(), g = this.ctx.createGain();
      o.type = 'square'; o.frequency.value = f; g.gain.value = 0.12;
      o.connect(g); g.connect(this.ctx.destination);
      o.start(t); o.stop(t + dur); t += dur + 0.06;
    }
  },
  vib(p) { if (cfg().vibrar && navigator.vibrate) { try { navigator.vibrate(p); } catch { /* */ } } },
  ok() { this.tom([2600], 0.09); this.vib(60); },
  alerta() { this.tom([1700, 1700], 0.11); this.vib([80, 80, 80]); },
  duplicado() { this.tom([900, 600], 0.15); this.vib([150, 100, 150]); },
  erro() { this.tom([300], 0.45); this.vib(400); },
};

// ------------------------------------------------------------ estado
// ------------------------------------------------------------ modo central (PC da loja)
/* Quando o app é aberto pelo endereço da Central de Inventário (http(s)://IP-do-PC/coletor/),
   cada leitura vai na hora para o PC. Sem rede, fica guardada aqui e é enviada depois. */
const Central = {
  ativo: false,
  online: false,
  inventario: null,
  token: LS.get('central_token', ''),
  nome: LS.get('central_nome', ''),
  fila: LS.get('central_fila', []),
  enviando: false,

  dispositivo() {
    let d = LS.get('dispositivo', '');
    if (!d) { d = 'web-' + Math.random().toString(36).slice(2, 10); LS.set('dispositivo', d); }
    return d;
  },
  salvarFila() { LS.set('central_fila', this.fila); },

  async req(metodo, rota, corpo, ms = 6000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch('/api/' + rota, {
        method: metodo, signal: ctl.signal, cache: 'no-store',
        headers: corpo ? { 'Content-Type': 'application/json' } : {},
        body: corpo ? JSON.stringify(corpo) : undefined,
      });
      let d = {};
      try { d = await r.json(); } catch { /* */ }
      this.online = true;
      return r.ok ? { ok: d } : { http: r.status, erro: d.erro || `Erro ${r.status}` };
    } catch {
      this.online = false;
      return { rede: true };
    } finally { clearTimeout(t); }
  },

  async detectar() {
    const r = await this.req('GET', 'info', null, 3000);
    if (r.ok && r.ok.central) { this.ativo = true; LS.set('central_modo', true); return; }
    // central desligada / sem Wi-Fi: continua no modo central se já entrou antes por este endereço
    this.ativo = r.rede && LS.get('central_modo', false);
  },

  /** Pede o código do inventário até entrar (ou o usuário cancelar). */
  async entrar(msg) {
    if (document.querySelector('dialog[open]')) return false;
    $('#cenNome').value = this.nome;
    for (;;) {
      $('#cenMsg').textContent = msg || '';
      $('#cenCodigo').value = '';
      if ((await abrir($('#dlgCentral'))) !== 'ok') return false;
      const c = cfg();
      const r = await this.req('POST', 'coletor/entrar', {
        codigo: $('#cenCodigo').value.trim(), dispositivo: this.dispositivo(),
        nome: $('#cenNome').value.trim(), tipo: 'WEB', operador: c.operador, setor: c.setor,
      });
      if (r.ok) {
        this.token = r.ok.token; this.nome = r.ok.nome; this.inventario = r.ok.inventario;
        LS.set('central_token', this.token); LS.set('central_nome', this.nome);
        mostrar('neutro', 'Conectado à central', '', this.inventario.nome, `Coletor ${this.nome}`);
        await this.carregarLeituras();
        this.sincronizar();
        return true;
      }
      msg = r.rede ? 'Sem conexão com a central. Confira o Wi-Fi.' : r.erro;
    }
  },

  async contato() {
    if (!this.token) return;
    const c = cfg();
    const r = await this.req('POST', 'coletor/contato', { token: this.token, operador: c.operador || null, setor: c.setor || null });
    if (r.ok) { this.inventario = r.ok.inventario; this.sincronizar(); }
    else if (r.http) this.tokenInvalido(r);
    atualizarTela();
  },

  tokenInvalido(r) {
    this.token = ''; LS.set('central_token', '');
    this.inventario = null;
    if (r.http === 410) {
      if (this.fila.length) toast(`${this.fila.length} leitura(s) pendente(s) descartada(s): inventário fechado`);
      this.fila = []; this.salvarFila();
      leituras = [];
    }
    Som.erro();
    mostrar('erro', r.http === 410 ? 'INVENTÁRIO FECHADO' : 'ENTRE NO INVENTÁRIO', '', r.erro, 'Digite o código do novo inventário');
    atualizarTela();
    this.entrar(r.erro);
  },

  async carregarLeituras() {
    if (!this.token) return;
    const r = await this.req('GET', 'coletor/leituras?token=' + encodeURIComponent(this.token));
    if (!r.ok) return;
    leituras = r.ok.leituras.reverse().map(daCentral).concat(this.fila.map(pendente));
    atualizarTela();
  },

  /** Envia a fila pendente, na ordem. */
  async sincronizar() {
    if (this.enviando || !this.token || !this.fila.length) return;
    this.enviando = true;
    let n = 0;
    try {
      while (this.fila.length && this.token) {
        const r = await this.req('POST', 'coletor/leitura', { token: this.token, ...this.fila[0] });
        if (r.rede) break;
        if (r.http === 401 || r.http === 410) { this.tokenInvalido(r); break; }
        this.fila.shift(); this.salvarFila(); n++;   // ok ou erro de dados: sai da fila
      }
    } finally { this.enviando = false; }
    if (n) { toast(`${n} leitura(s) pendente(s) enviada(s) à central`); await this.carregarLeituras(); }
  },
};

/** leitura devolvida pela central → formato usado na tela/CSV */
function daCentral(l) {
  return {
    id: l.id, ean: l.ean, codprod: l.codprod, descricao: l.descricao, estoque: l.estoque,
    departamento: l.departamento, secao: l.secao, desconhecido: !!l.desconhecido,
    setor: l.setor, operador: l.operador, dataHora: l.data_hora, filial: cfg().filial,
    contagemId: Central.inventario ? 'INV' + Central.inventario.id : '', chave: l.codprod ? 'P:' + l.codprod : l.ean,
  };
}
function pendente(p) {
  return { pendente: true, ean: p.codigo, setor: p.setor, operador: p.operador, dataHora: p.data_hora, descricao: '(aguardando envio)' };
}

async function processarCentral(codigo, origem, c) {
  if (!Central.token) { Som.erro(); mostrar('erro', 'ENTRE NO INVENTÁRIO', codigo, 'Digite o código do inventário', ''); Central.entrar(); return; }
  const item = { codigo, setor: c.setor, operador: c.operador, origem, data_hora: agora() };
  const guardar = () => {
    Central.fila.push(item); Central.salvarFila();
    leituras.push(pendente(item));
    Som.alerta();
    mostrar('semest', 'GUARDADO • SEM CONEXÃO', codigo, 'A leitura será enviada quando a central responder',
      `${Central.fila.length} pendente(s) neste aparelho`, leituras[leituras.length - 1]);
    atualizarTela();
  };
  if (Central.fila.length) { guardar(); Central.sincronizar(); return; }
  const r = await Central.req('POST', 'coletor/leitura', { token: Central.token, ...item });
  if (r.rede) { guardar(); return; }
  if (r.http === 401 || r.http === 410) { Central.tokenInvalido(r); return; }
  if (r.http) { Som.erro(); mostrar('erro', 'ERRO', codigo, r.erro, ''); return; }

  const x = r.ok, l = x.leitura;
  const loc = [l.departamento, l.secao].filter(Boolean).join(' › ');
  const pes = (loc ? loc + '\n' : '') + (x.pesavel ? `PESÁVEL (balança ${x.codigo_balanca})  ` : '');
  if (x.status === 'JA_LIDO') {
    Som.duplicado();
    const outroEan = l.ean !== codigo ? `Mesmo produto já lido pelo EAN ${l.ean}\n` : '';
    const quem = x.outro_coletor ? ` (coletor ${l.coletor_nome})` : '';
    mostrar('dup', 'JÁ LIDO', codigo, l.descricao || '', `${outroEan}Lido em "${l.setor}" às ${hora(l.data_hora)} por ${l.operador}${quem}`,
      { ...daCentral(l), coletor: l.coletor_nome, jaLido: true });
  } else {
    const nova = daCentral(l);
    leituras.push(nova);
    if (x.status === 'DESCONHECIDO') {
      Som.alerta();
      mostrar('desc', 'EAN DESCONHECIDO', l.ean, 'Não está no catálogo da central', pes + 'Gravado mesmo assim', nova);
    } else if (x.status === 'SEM_ESTOQUE') {
      Som.alerta();
      mostrar('semest', 'OK • SEM ESTOQUE NO SISTEMA', l.ean, l.descricao || '', `${pes}Cód ${l.codprod || ''} • Estoque ${l.estoque}`, nova);
    } else {
      Som.ok();
      mostrar('ok', 'OK', l.ean, l.descricao || '', `${pes}Cód ${l.codprod || ''} • Estoque ${l.estoque}`, nova);
    }
  }
  atualizarTela();
}

let contagemId = 0;
let temCatalogo = false;
let leituras = [];          // da contagem aberta, em ordem de leitura
let ultimo = { c: '', t: 0 };
let fila = Promise.resolve();

// ------------------------------------------------------------ tela
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, 2600);
}

const ICONES = { neutro: '▮', ok: '✓', semest: '!', desc: '?', dup: '↺', erro: '✕' };
let cardLeitura = null;      // leitura mostrada no cartão grande (toque abre o detalhe)
let filtro = '';             // filtro da lista: '', setor, semest, desc, pend ou S:<setor>
function mostrar(classe, status, ean, desc, info, leitura = null) {
  cardLeitura = leitura;
  const card = $('#card');
  card.className = 'card ' + classe + (leitura ? ' tocavel' : '');
  void card.offsetWidth;
  card.classList.add('pop');
  $('#cIco').textContent = ICONES[classe] || '▮';
  $('#cStatus').textContent = status;
  $('#cEan').textContent = ean || '';
  $('#cDesc').textContent = desc || '';
  $('#cInfo').textContent = info || '';
}

function atualizarTela() {
  const c = cfg();
  $('#txtOperador').textContent = c.operador || '—';
  $('#txtSetor').textContent = c.setor || 'ESCOLHER';
  const noSetor = c.setor ? leituras.filter((l) => l.setor === c.setor).length : 0;
  if (Central.ativo) {
    const pend = Central.fila.length;
    $('#txtContagem').textContent = !Central.token
      ? 'Toque em ⋮ → Entrar no inventário para começar'
      : !Central.online
        ? `Sem conexão com a central. As leituras ficam guardadas aqui${pend ? ` (${pend})` : ''} e são enviadas sozinhas.`
        : `🖥 ${Central.inventario ? Central.inventario.nome : 'Central'} · coletor ${Central.nome}` + (pend ? ` · enviando ${pend}…` : '');
    $('#txtContagem').classList.toggle('alerta', !Central.online || !Central.token);
  } else {
    $('#txtContagem').textContent =
      `Contagem #${contagemId} · Filial ${c.filial || '?'} · ${temCatalogo ? 'catálogo carregado' : 'sem catálogo (só EAN)'}`;
    $('#txtContagem').classList.remove('alerta');
  }

  // pílula de conexão no topo
  const pil = $('#pilula');
  pil.className = 'pilula';
  if (!Central.ativo) $('#pilulaTxt').textContent = `Modo CSV · #${contagemId}`;
  else if (!Central.token) { pil.classList.add('off'); $('#pilulaTxt').textContent = 'Fora do inventário'; }
  else if (!Central.online) { pil.classList.add('off'); $('#pilulaTxt').textContent = 'Sem conexão'; }
  else if (Central.fila.length) { pil.classList.add('pend'); $('#pilulaTxt').textContent = `${Central.fila.length} pendente(s)`; }
  else $('#pilulaTxt').textContent = 'Central conectada';
  $('#txtTotal').textContent = leituras.length ? `${leituras.length} itens · ${noSetor} neste setor` : '';
  $('#btnResumo').hidden = !leituras.length;
  $('#filtros').hidden = !leituras.length;
  const fp = $('#filtros [data-f="pend"]');
  fp.hidden = !leituras.some((l) => l.pendente);
  if (filtro === 'pend' && fp.hidden) filtro = '';
  $('#filtros').querySelectorAll('button').forEach((b) => b.classList.toggle('ativo', b.dataset.f === filtro || (filtro.startsWith('S:') && b.dataset.f === 'setor' && filtro.slice(2) === c.setor)));
  let extra = $('#filtros [data-f^="S:"]');
  if (filtro.startsWith('S:') && filtro.slice(2) !== c.setor) {
    if (!extra) { extra = document.createElement('button'); $('#filtros').append(extra); }
    extra.dataset.f = filtro; extra.textContent = filtro.slice(2) + ' ✕'; extra.className = 'ativo';
  } else if (extra) extra.remove();

  const ul = $('#lista');
  const ultimoId = ul.dataset.ult || '';
  ul.replaceChildren();
  const filtradas = leituras.filter((l) => passaFiltro(l, c));
  const mostrar200 = filtradas.slice(-200).reverse();
  if (!mostrar200.length) {
    const li = document.createElement('li'); li.className = 'lista-vazia';
    li.innerHTML = leituras.length ? '<b>∅</b>Nada com esse filtro.' : '<b>▮▮▯▮</b>Nenhuma leitura ainda. Bipe o primeiro produto da prateleira.';
    ul.append(li);
  }
  mostrar200.forEach((l, i) => {
    const li = document.createElement('li');
    if (l.pendente) li.classList.add('pend');
    else if (l.desconhecido) li.classList.add('desc');
    else if (l.estoque != null && l.estoque <= 0) li.classList.add('semest');
    if (i === 0 && ultimoId && String(l.id ?? l.dataHora) !== ultimoId) li.classList.add('novo');
    const txt = document.createElement('div'); txt.className = 'txt';
    const l1 = document.createElement('div'); l1.className = 'l1';
    l1.textContent = l.descricao || (l.desconhecido ? 'EAN desconhecido' : l.ean);
    const l2 = document.createElement('div'); l2.className = 'l2';
    const ean = document.createElement('span'); ean.className = 'ean'; ean.textContent = l.ean;
    l2.append(ean, ' · ' + [hora(l.dataHora), l.setor, l.operador, l.pesavel ? 'pesável' : '',
      l.estoque != null ? 'estoque ' + l.estoque : ''].filter(Boolean).join(' · '));
    txt.append(l1, l2);
    li.append(txt);
    li.onclick = (e) => { if (!e.target.closest('button')) abrirDetalhe(l); };
    if (!l.pendente) {
      const b = document.createElement('button'); b.textContent = '✕'; b.setAttribute('aria-label', 'Apagar leitura');
      b.onclick = (e) => { e.stopPropagation(); removerComConfirmacao(l); };
      li.append(b);
    }
    ul.append(li);
  });
  ul.dataset.ult = mostrar200.length ? String(mostrar200[0].id ?? mostrar200[0].dataHora) : '';
}

function situacao(l) {
  if (l.pendente) return { cls: 'pend', ico: '⏳', txt: 'AGUARDANDO ENVIO', exp: 'Ainda não chegou na central. Vai sozinha quando a conexão voltar.' };
  if (l.jaLido) return { cls: 'dup', ico: '↺', txt: 'JÁ LIDO ANTES', exp: 'Este produto já tinha sido bipado — a leitura repetida foi bloqueada.' };
  if (l.desconhecido) return { cls: 'desc', ico: '?', txt: 'EAN DESCONHECIDO', exp: 'Não existe no catálogo. Fica registrado para conferência.' };
  if (l.estoque != null && l.estoque <= 0) return { cls: 'semest', ico: '!', txt: 'SEM ESTOQUE NO SISTEMA', exp: 'Está na gôndola, mas o sistema diz estoque ≤ 0.' };
  return { cls: 'ok', ico: '✓', txt: 'OK', exp: l.codprod || !temCatalogo ? 'Produto encontrado na gôndola.' : 'Gravado (sem catálogo carregado).' };
}

function passaFiltro(l, c) {
  if (!filtro) return true;
  if (filtro === 'setor') return l.setor === c.setor;
  if (filtro.startsWith('S:')) return l.setor === filtro.slice(2);
  if (filtro === 'pend') return !!l.pendente;
  if (filtro === 'desc') return !l.pendente && !!l.desconhecido;
  if (filtro === 'semest') return !l.pendente && !l.desconhecido && l.estoque != null && l.estoque <= 0;
  return true;
}

function filtrar(f) {
  filtro = filtro === f && f ? '' : f;
  atualizarTela();
  $('#cabLista').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function abrirDetalhe(l) {
  if (!l) return;
  const s = situacao(l);
  $('#dtCab').className = 'dt-cab ' + s.cls;
  $('#dtIco').textContent = s.ico;
  $('#dtStatus').textContent = s.txt;
  $('#dtDesc').textContent = l.descricao && !l.pendente ? l.descricao : (l.desconhecido ? 'EAN desconhecido' : l.ean);
  $('#dtExplica').textContent = s.exp;
  const dl = $('#dtCampos');
  dl.replaceChildren();
  const campo = (rot, val, cls = '') => {
    if (val == null || val === '') return;
    const d = document.createElement('div'); if (cls) d.className = cls;
    const dt = document.createElement('dt'); dt.textContent = rot;
    const dd = document.createElement('dd'); dd.textContent = val;
    d.append(dt, dd); dl.append(d);
  };
  campo('Código de barras', l.ean, 'largo mono');
  campo('Cód. produto', l.codprod);
  campo('Estoque no sistema', l.estoque != null ? String(l.estoque).replace('.', ',') : '', l.estoque != null && l.estoque <= 0 ? 'neg' : '');
  campo('Departamento', l.departamento, 'largo');
  campo('Seção', l.secao, 'largo');
  campo('Setor / corredor', l.setor);
  campo('Operador', l.operador);
  campo('Hora', l.dataHora ? `${l.dataHora.slice(8, 10)}/${l.dataHora.slice(5, 7)} às ${hora(l.dataHora)}` : '');
  campo('Coletor', l.coletor);
  campo('Pesável', l.pesavel ? 'Sim (balança)' : '');
  const noSetor = leituras.filter((x) => x.setor === l.setor).length;
  $('#dtSetorInfo').textContent = l.setor ? `${noSetor} leitura(s) deste aparelho no setor "${l.setor}".` : '';
  $('#dtFiltrar').hidden = !l.setor;
  $('#dtApagar').hidden = !!l.pendente || l.id == null || (Central.ativo && !Central.token);
  const r = await abrir($('#dlgDetalhe'));
  if (r === 'apagar') {
    const alvo = l.jaLido ? leituras.find((x) => x.id === l.id) || l : l;
    removerComConfirmacao(alvo);
  } else if (r === 'setor') {
    filtro = 'S:' + l.setor;
    atualizarTela();
    $('#cabLista').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

async function abrirResumo() {
  const c = cfg();
  const reais = leituras.filter((l) => !l.pendente);
  const n = {
    ok: reais.filter((l) => !l.desconhecido && !(l.estoque != null && l.estoque <= 0)).length,
    semest: reais.filter((l) => !l.desconhecido && l.estoque != null && l.estoque <= 0).length,
    desc: reais.filter((l) => l.desconhecido).length,
    pend: leituras.length - reais.length,
  };
  const ini = leituras.find((l) => l.dataHora);
  const fim = [...leituras].reverse().find((l) => l.dataHora);
  let ritmo = '';
  if (ini && fim && leituras.length > 1) {
    const min = Math.max(1, (new Date(fim.dataHora.replace(' ', 'T')) - new Date(ini.dataHora.replace(' ', 'T'))) / 60000);
    ritmo = ` · ${(leituras.length / min).toFixed(1).replace('.', ',')} por minuto`;
  }
  $('#rsSub').textContent = `${leituras.length} leitura(s)` + (ini ? ` desde ${hora(ini.dataHora)}` : '') + ritmo;
  const tiles = [['', 'Total', leituras.length, 'todas'], ['ok', 'OK', n.ok, ''], ['semest', 'Sem estoque', n.semest, 'semest'],
    ['desc', 'Desconhecidos', n.desc, 'desc']];
  if (n.pend) tiles.push(['pend', 'Pendentes', n.pend, 'pend']);
  const box = $('#rsTiles');
  box.replaceChildren();
  for (const [cls, rot, val, f] of tiles) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'rs-tile ' + cls;
    b.innerHTML = `<small></small><b></b>`;
    b.querySelector('small').textContent = rot; b.querySelector('b').textContent = val;
    if (f) b.onclick = () => { $('#dlgResumo').close(); filtro = ''; filtrar(f === 'todas' ? '' : f); };
    else b.disabled = true;
    box.append(b);
  }
  const porSetor = {};
  for (const l of leituras) porSetor[l.setor || '(sem setor)'] = (porSetor[l.setor || '(sem setor)'] || 0) + 1;
  const lista = Object.entries(porSetor).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...lista.map((x) => x[1]));
  const sb = $('#rsSetores');
  sb.replaceChildren();
  for (const [nome, qt] of lista) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'rs-setor' + (nome === c.setor ? ' atual' : '');
    b.innerHTML = '<span class="nome"></span><span class="barra"><i></i></span><b></b>';
    b.querySelector('.nome').textContent = nome + (nome === c.setor ? ' (atual)' : '');
    b.querySelector('i').style.width = (100 * qt) / max + '%';
    b.querySelector('b').textContent = qt;
    b.onclick = () => { $('#dlgResumo').close(); filtro = ''; filtrar(nome === c.setor ? 'setor' : 'S:' + nome); };
    sb.append(b);
  }
  await abrir($('#dlgResumo'));
}

function focarCampo() {
  if (cfg().leitorFisico && !document.querySelector('dialog[open]')) $('#inCodigo').focus({ preventScroll: true });
}

// ------------------------------------------------------------ diálogos
function abrir(dlg) {
  if (dlg.open) return Promise.resolve(null);   // já aberto: não abre duas vezes
  return new Promise((res) => {
    dlg.returnValue = '';
    dlg.addEventListener('close', () => { res(dlg.returnValue); focarCampo(); }, { once: true });
    dlg.showModal();
  });
}

async function confirmar(titulo, texto, ok = 'OK') {
  $('#confTitulo').textContent = titulo;
  $('#confTexto').textContent = texto;
  $('#confOk').textContent = ok;
  return (await abrir($('#dlgConfirma'))) === 'ok';
}

async function pedirOperador() {
  if (document.querySelector('dialog[open]')) return;
  $('#inOperador').value = cfg().operador;
  const r = await abrir($('#dlgOperador'));
  const v = $('#inOperador').value.trim().toUpperCase();
  if (r === 'ok' && v) { LS.set('operador', v); Central.contato(); }
  atualizarTela();
  if (r === 'ok' && !cfg().setor) await pedirSetor();
}

async function pedirSetor() {
  const dlg = $('#dlgSetor');
  if (document.querySelector('dialog[open]')) return;
  $('#inSetor').value = '';
  const usados = [...new Set([cfg().setor, ...(await DB.setores())].filter(Boolean))];
  const box = $('#setoresUsados');
  box.replaceChildren();
  $('#pSetoresUsados').hidden = usados.length === 0;
  for (const s of usados) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = s;
    b.onclick = () => { $('#inSetor').value = s; dlg.close('ok'); };
    box.append(b);
  }
  const r = await abrir(dlg);
  const v = $('#inSetor').value.trim().toUpperCase();
  if (r === 'ok' && v) {
    LS.set('setor', v);
    Central.contato();
    mostrar('neutro', 'Setor: ' + v, '', 'Pode bipar', '');
  }
  atualizarTela();
}

// ------------------------------------------------------------ leitura
function receber(bruto, origem) {
  const codigo = Barcode.limpar(bruto);
  if (!codigo) return;
  const t = Date.now();
  // câmera lê o mesmo código várias vezes por segundo
  const janela = origem === 'CAMERA' ? 2500 : 1500;
  if (origem !== 'MANUAL' && codigo === ultimo.c && t - ultimo.t < janela) return;
  if (origem === 'CAMERA' && t - ultimo.t < 700) return;
  ultimo = { c: codigo, t };
  fila = fila.then(() => processar(codigo, origem)).catch((e) => {
    Som.erro(); mostrar('erro', 'ERRO', codigo, String(e && e.message || e), '');
  });
}

async function processar(codigo, origem) {
  const c = cfg();
  if (!c.operador || !c.setor) {
    Som.erro();
    mostrar('erro', 'ESCOLHA O SETOR', codigo, 'Informe operador e setor antes de bipar', '');
    if (!c.operador) pedirOperador(); else pedirSetor();
    return;
  }
  if (Central.ativo) return processarCentral(codigo, origem, c);
  if (!DB.db) { Som.erro(); mostrar('erro', 'AGUARDE', codigo, 'O app ainda está carregando. Bipe de novo em um instante.', ''); return; }
  const info = Barcode.analisar(codigo, c.pesavel, c.digitos);
  const produto = temCatalogo ? await DB.buscarProduto(info) : null;
  const desconhecido = temCatalogo && !produto;
  // caixa e unidade (EANs diferentes) do mesmo produto contam como uma leitura só
  const chave = produto && produto.codprod ? 'P:' + produto.codprod : info.chave;
  const r = await DB.registrar({
    contagemId, ean: info.ean, chave, pesavel: info.pesavel,
    setor: c.setor, operador: c.operador, filial: c.filial, dataHora: agora(), origem,
    codprod: produto ? produto.codprod : null, descricao: produto ? produto.descricao : null,
    estoque: produto && produto.estoque != null ? produto.estoque : null, desconhecido,
    departamento: produto ? produto.departamento || null : null,
    secao: produto ? produto.secao || null : null,
  });

  const loc = [produto && produto.departamento, produto && produto.secao].filter(Boolean).join(' › ');
  const pes = (loc ? loc + '\n' : '') + (info.pesavel ? `PESÁVEL (balança ${info.codigoBalanca})  ` : '');
  if (r.dup) {
    Som.duplicado();
    const e = r.leitura;
    const outroEan = e.ean !== codigo ? `Mesmo produto já lido pelo EAN ${e.ean}\n` : '';
    mostrar('dup', 'JÁ LIDO', codigo, e.descricao || '', `${outroEan}Lido em "${e.setor}" às ${hora(e.dataHora)} por ${e.operador}`, { ...e, jaLido: true });
  } else {
    const l = r.leitura;
    leituras.push(l);
    if (desconhecido) {
      Som.alerta();
      mostrar('desc', 'EAN DESCONHECIDO', l.ean, 'Não está no catálogo importado', pes + 'Gravado mesmo assim', l);
    } else if (produto && produto.estoque != null && produto.estoque <= 0) {
      Som.alerta();
      mostrar('semest', 'OK • SEM ESTOQUE NO SISTEMA', l.ean, l.descricao || '', `${pes}Cód ${l.codprod || ''} • Estoque ${produto.estoque}`, l);
    } else {
      Som.ok();
      const est = produto && produto.estoque != null ? ` • Estoque ${produto.estoque}` : '';
      mostrar('ok', 'OK', l.ean, l.descricao || '(sem catálogo)', pes + (l.codprod ? 'Cód ' + l.codprod : '') + est, l);
    }
  }
  atualizarTela();
}

// ------------------------------------------------------------ câmera
let cam = null;
let camLigada = false;

async function alternarCamera() {
  Som.destravar();
  if (camLigada) { await desligarCamera(); return; }
  if (typeof Html5Qrcode === 'undefined') { toast('Leitor de câmera não carregou'); return; }
  if (!window.isSecureContext) { toast('A câmera só funciona em endereço https://'); return; }
  const F = Html5QrcodeSupportedFormats;
  $('#reader').hidden = false;
  cam = cam || new Html5Qrcode('reader', {
    formatsToSupport: [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128, F.ITF, F.CODE_39],
    experimentalFeatures: { useBarCodeDetectorIfSupported: true },
    verbose: false,
  });
  try {
    await cam.start(
      { facingMode: 'environment' },
      {
        fps: 12,
        qrbox: (w, h) => ({ width: Math.max(120, Math.floor(w * 0.85)), height: Math.max(60, Math.floor(Math.min(h, w) * 0.4)) }),
      },
      (txt) => receber(txt, 'CAMERA'),
      () => { /* nenhum código neste quadro */ },
    );
    camLigada = true;
    $('#btnCamera').textContent = '⏹ Desligar câmera';
  } catch (e) {
    $('#reader').hidden = true;
    Som.erro();
    mostrar('erro', 'CÂMERA INDISPONÍVEL', '', 'Permita o acesso à câmera nas configurações do navegador.', String(e && e.message || e));
  }
}

async function desligarCamera() {
  if (cam && camLigada) { try { await cam.stop(); } catch { /* */ } }
  camLigada = false;
  $('#reader').hidden = true;
  $('#btnCamera').textContent = '📷 Ligar câmera';
}

// ------------------------------------------------------------ ações
async function removerComConfirmacao(l) {
  const ok = await confirmar('Apagar leitura?', `${l.ean}\n${l.descricao || ''}\nSetor ${l.setor} • ${hora(l.dataHora)}`, 'Apagar');
  if (!ok) return;
  if (Central.ativo) {
    const r = await Central.req('POST', 'coletor/apagar', { token: Central.token, id: l.id });
    if (r.rede) { toast('Sem conexão com a central: tente de novo'); return; }
    if (r.http === 401 || r.http === 410) { Central.tokenInvalido(r); return; }
    if (r.http) { toast(r.erro); return; }
  } else {
    await DB.remover(l.id);
  }
  leituras = leituras.filter((x) => x.id !== l.id);
  ultimo = { c: '', t: 0 };
  mostrar('neutro', 'Leitura apagada', l.ean, l.descricao || '', '');
  atualizarTela();
}

let ultimoCsv = null; // { nome, texto }

async function finalizar() {
  if (!leituras.length) { toast('Nada bipado nesta contagem'); return; }
  if (Central.ativo) {   // na central o inventário é fechado no PC; aqui só sai uma cópia
    const nome = `leituras_${(Central.nome || 'coletor').replace(/\W+/g, '_')}_${agora().replace(/\D/g, '')}.csv`;
    ultimoCsv = { nome, texto: Csv.gerar(leituras.filter((l) => !l.pendente)) };
    LS.set('ultimoCsv', ultimoCsv);
    mostrarExport(`Cópia das leituras deste aparelho (${leituras.length} itens).\nO inventário é fechado no PC da central.`);
    return;
  }
  const ok = await confirmar(`Finalizar contagem #${contagemId}?`,
    `${leituras.length} itens serão exportados em CSV.\nDepois disso uma nova contagem começa do zero.`, 'Finalizar e exportar');
  if (!ok) return;
  await desligarCamera();
  const c = cfg();
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const nome = `leituras_F${c.filial || '0'}_C${contagemId}_${ts}.csv`;
  const texto = Csv.gerar(leituras);
  ultimoCsv = { nome, texto };
  LS.set('ultimoCsv', ultimoCsv);
  await DB.finalizar(contagemId, nome);
  const anterior = contagemId, n = leituras.length;
  contagemId = await DB.contagemAberta();
  leituras = [];
  ultimo = { c: '', t: 0 };
  mostrar('neutro', `Contagem #${anterior} exportada`, '', nome, `${n} itens • nova contagem #${contagemId} aberta`);
  atualizarTela();
  mostrarExport(`${n} itens\n${nome}`);
}

function arquivoCsv() {
  return new File([ultimoCsv.texto], ultimoCsv.nome, { type: 'text/csv' });
}

function mostrarExport(texto) {
  $('#expTexto').textContent = texto;
  const f = arquivoCsv();
  $('#btnCompartilhar').hidden = !(navigator.canShare && navigator.canShare({ files: [f] }));
  abrir($('#dlgExport'));
}

function baixar() {
  const url = URL.createObjectURL(arquivoCsv());
  const a = document.createElement('a');
  a.href = url; a.download = ultimoCsv.nome;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function compartilhar() {
  try {
    await navigator.share({ files: [arquivoCsv()], title: 'Leituras de gôndola' });
  } catch (e) {
    if (e && e.name !== 'AbortError') toast('Não deu para compartilhar; use Baixar');
  }
}

async function importarCatalogo(file) {
  mostrar('neutro', 'Importando catálogo…', '', file.name, '');
  try {
    const r = Csv.importar(Csv.decodificar(await file.arrayBuffer()));
    const n = await DB.substituirProdutos(r.produtos);
    temCatalogo = (await DB.totalProdutos()) > 0;
    mostrar('neutro', 'Catálogo importado', '', `${n} produtos`, r.ignoradas ? `${r.ignoradas} linhas sem EAN ignoradas` : '');
  } catch (e) {
    Som.erro();
    mostrar('erro', 'ERRO NA IMPORTAÇÃO', '', String(e && e.message || e), '');
  }
  atualizarTela();
}

async function configuracoes() {
  const c = cfg();
  $('#cfgFilial').value = c.filial;
  $('#cfgPesavel').checked = c.pesavel;
  $('#cfgDigitos').value = c.digitos;
  $('#cfgLeitorFisico').checked = c.leitorFisico;
  $('#cfgBipe').checked = c.bipe;
  $('#cfgVibrar').checked = c.vibrar;
  if ((await abrir($('#dlgConfig'))) !== 'ok') return;
  LS.set('filial', $('#cfgFilial').value.trim());
  LS.set('pesavel', $('#cfgPesavel').checked);
  LS.set('digitos', Math.min(6, Math.max(4, parseInt($('#cfgDigitos').value, 10) || 4)));
  LS.set('leitorFisico', $('#cfgLeitorFisico').checked);
  LS.set('bipe', $('#cfgBipe').checked);
  LS.set('vibrar', $('#cfgVibrar').checked);
  aplicarModoLeitor();
  atualizarTela();
}

function aplicarModoLeitor() {
  // leitor físico: sem teclado virtual, campo sempre focado para receber o "wedge"
  $('#inCodigo').setAttribute('inputmode', cfg().leitorFisico ? 'none' : 'numeric');
  focarCampo();
}

async function menu() {
  $('#mnCentral').hidden = !Central.ativo;
  const r = await abrir($('#dlgMenu'));
  if (r === 'central') Central.entrar();
  else if (r === 'importar') $('#inArquivo').click();
  else if (r === 'ultimo') {
    ultimoCsv = ultimoCsv || LS.get('ultimoCsv', null);
    if (ultimoCsv) mostrarExport(ultimoCsv.nome); else toast('Nenhum CSV exportado ainda');
  } else if (r === 'config') configuracoes();
  else if (r === 'ajuda') abrir($('#dlgAjuda'));
}

// ------------------------------------------------------------ início
async function iniciar() {
  document.addEventListener('pointerdown', () => Som.destravar(), { once: true });
  document.addEventListener('keydown', () => Som.destravar(), { once: true });

  $('#btnOperador').onclick = pedirOperador;
  $('#btnSetor').onclick = pedirSetor;
  $('#btnCamera').onclick = alternarCamera;
  $('#btnDesfazer').onclick = () => {
    const l = leituras[leituras.length - 1];
    if (l) removerComConfirmacao(l); else toast('Nenhuma leitura nesta contagem');
  };
  $('#btnFinalizar').onclick = finalizar;
  $('#card').onclick = () => { if (cardLeitura) abrirDetalhe(cardLeitura); };
  $('#btnResumo').onclick = abrirResumo;
  $('#filtros').onclick = (e) => { const b = e.target.closest('button'); if (b) filtrar(b.dataset.f.startsWith('S:') ? '' : b.dataset.f); };
  $('#btnMenu').onclick = menu;
  $('#btnBaixar').onclick = baixar;
  $('#btnCompartilhar').onclick = compartilhar;
  $('#inArquivo').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importarCatalogo(f); };
  $('#formCodigo').onsubmit = (e) => {
    e.preventDefault();
    Som.destravar();
    const v = $('#inCodigo').value;
    $('#inCodigo').value = '';
    receber(v, cfg().leitorFisico ? 'WEDGE' : 'MANUAL');
    focarCampo();
  };
  // leitor que termina com TAB em vez de Enter
  $('#inCodigo').addEventListener('keydown', (e) => {
    if (e.key === 'Tab') { e.preventDefault(); $('#formCodigo').requestSubmit(); }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) desligarCamera(); });

  try {
    await DB.open();
  } catch (e) {
    mostrar('erro', 'SEM ARMAZENAMENTO', '', 'O navegador bloqueou o banco local (modo privado?).', String(e));
    return;
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  contagemId = await DB.contagemAberta();
  await Central.detectar();
  if (Central.ativo) {
    $('#btnFinalizar').textContent = 'Exportar cópia (CSV)';
    leituras = Central.fila.map(pendente);
    if (Central.token) { await Central.contato(); await Central.carregarLeituras(); }
    setInterval(() => Central.contato(), 15000);
    window.addEventListener('online', () => Central.contato());
  } else {
    leituras = await DB.leituras(contagemId);
  }
  temCatalogo = (await DB.totalProdutos()) > 0;
  aplicarModoLeitor();
  atualizarTela();

  if (!cfg().operador) await pedirOperador();
  else if (!cfg().setor) await pedirSetor();
  if (Central.ativo && !Central.token) await Central.entrar();

  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

iniciar();

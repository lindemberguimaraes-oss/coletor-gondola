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

function mostrar(classe, status, ean, desc, info) {
  $('#card').className = 'card ' + classe;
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
  $('#txtContagem').textContent =
    `Contagem #${contagemId} • Filial ${c.filial || '?'} • ${leituras.length} itens (setor: ${noSetor}) • ${temCatalogo ? 'catálogo OK' : 'sem catálogo'}`;

  const ul = $('#lista');
  ul.replaceChildren();
  for (const l of leituras.slice(-200).reverse()) {
    const li = document.createElement('li');
    const marca = l.desconhecido ? '⚠ ' : (l.estoque != null && l.estoque <= 0 ? '◐ ' : '');
    const txt = document.createElement('div'); txt.className = 'txt';
    const l1 = document.createElement('div'); l1.className = 'l1';
    l1.textContent = `${marca}${l.ean}  ${l.descricao || ''}`;
    const l2 = document.createElement('div'); l2.className = 'l2';
    l2.textContent = [l.setor, hora(l.dataHora), l.operador, l.secao || '', l.pesavel ? 'pesável' : '',
      l.estoque != null ? 'est ' + l.estoque : ''].filter(Boolean).join(' • ');
    txt.append(l1, l2);
    const b = document.createElement('button'); b.textContent = 'Apagar';
    b.onclick = () => removerComConfirmacao(l);
    li.append(txt, b);
    ul.append(li);
  }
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
  if (r === 'ok' && v) LS.set('operador', v);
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
    mostrar('dup', 'JÁ LIDO', codigo, e.descricao || '', `${outroEan}Lido em "${e.setor}" às ${hora(e.dataHora)} por ${e.operador}`);
  } else {
    const l = r.leitura;
    leituras.push(l);
    if (desconhecido) {
      Som.alerta();
      mostrar('desc', 'EAN DESCONHECIDO', l.ean, 'Não está no catálogo importado', pes + 'Gravado mesmo assim');
    } else if (produto && produto.estoque != null && produto.estoque <= 0) {
      Som.alerta();
      mostrar('semest', 'OK • SEM ESTOQUE NO SISTEMA', l.ean, l.descricao || '', `${pes}Cód ${l.codprod || ''} • Estoque ${produto.estoque}`);
    } else {
      Som.ok();
      const est = produto && produto.estoque != null ? ` • Estoque ${produto.estoque}` : '';
      mostrar('ok', 'OK', l.ean, l.descricao || '(sem catálogo)', pes + (l.codprod ? 'Cód ' + l.codprod : '') + est);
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
  await DB.remover(l.id);
  leituras = leituras.filter((x) => x.id !== l.id);
  ultimo = { c: '', t: 0 };
  mostrar('neutro', 'Leitura apagada', l.ean, l.descricao || '', '');
  atualizarTela();
}

let ultimoCsv = null; // { nome, texto }

async function finalizar() {
  if (!leituras.length) { toast('Nada bipado nesta contagem'); return; }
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
  const r = await abrir($('#dlgMenu'));
  if (r === 'importar') $('#inArquivo').click();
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
  leituras = await DB.leituras(contagemId);
  temCatalogo = (await DB.totalProdutos()) > 0;
  aplicarModoLeitor();
  atualizarTela();

  if (!cfg().operador) pedirOperador();
  else if (!cfg().setor) pedirSetor();

  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

iniciar();

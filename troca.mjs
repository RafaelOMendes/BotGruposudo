// Troca de rosto: põe o rosto da pessoa de uma foto no lugar do rosto de outra, sem mexer no resto da
// imagem (cenário, texto, legenda). É o mesmo processo do insightface/FaceFusion:
//  - SCRFD (det_10g): acha os rostos e os 5 pontos (olhos, nariz, cantos da boca);
//  - ArcFace (w600k_r50): tira a "identidade" do rosto novo;
//  - inswapper_128: redesenha o rosto da imagem base com essa identidade (mesma pose, luz e expressão);
//  - GFPGAN 1.4: devolve a nitidez (o inswapper trabalha em 128 px).
// Só a região do rosto é colada de volta (com borda suave). Tudo roda local, na CPU.
// Os modelos (~1,1 GB) ficam em .modelos/ e são baixados sozinhos no primeiro uso.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const PASTA = path.join(path.dirname(fileURLToPath(import.meta.url)), '.modelos');
const MODELOS = {
  deteccao: { arquivo: 'troca-deteccao.onnx', url: 'https://huggingface.co/public-data/insightface/resolve/main/models/buffalo_l/det_10g.onnx', min: 15e6 },
  arcface: { arquivo: 'troca-arcface.onnx', url: 'https://huggingface.co/public-data/insightface/resolve/main/models/buffalo_l/w600k_r50.onnx', min: 150e6 },
  inswapper: { arquivo: 'troca-inswapper.onnx', url: 'https://huggingface.co/ezioruan/inswapper_128.onnx/resolve/main/inswapper_128.onnx', min: 500e6 },
  gfpgan: { arquivo: 'troca-gfpgan.onnx', url: 'https://github.com/facefusion/facefusion-assets/releases/download/models-3.0.0/gfpgan_1.4.onnx', min: 300e6 },
};
const LADO_DETECCAO = 640;
// Posição dos 5 pontos do rosto alinhado (ArcFace, em 112 px) e do FFHQ (GFPGAN, em fração de 512).
const PONTOS_ARCFACE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
const PONTOS_FFHQ = [[0.37691676, 0.46864664], [0.62285697, 0.46912813], [0.50123859, 0.61331904], [0.39308822, 0.72541100], [0.61150205, 0.72490465]];

let ortP = null;
const sessoes = {};
let emap = null; // matriz 512x512 do inswapper (identidade ArcFace → espaço do modelo)
let fila = Promise.resolve(); // uma troca por vez (memória/CPU)

async function baixar({ arquivo, url, min }) {
  const destino = path.join(PASTA, arquivo);
  if (fs.existsSync(destino) && fs.statSync(destino).size > min) return destino;
  fs.mkdirSync(PASTA, { recursive: true });
  const r = await fetch(url, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!r.ok) throw new Error(`não baixou o modelo de troca de rosto ${arquivo} (${r.status})`);
  fs.writeFileSync(`${destino}.tmp`, Buffer.from(await r.arrayBuffer()));
  fs.renameSync(`${destino}.tmp`, destino);
  return destino;
}

function sessao(nome) {
  sessoes[nome] ??= (async () => {
    ortP ??= import('onnxruntime-node');
    const ort = await ortP;
    // Só CPU (a placa fica para o ComfyUI), sem "arena" de memória (igual ao contorno.mjs).
    const opcoes = { executionProviders: ['cpu'], enableCpuMemArena: false, enableMemPattern: false, logSeverityLevel: 3 };
    return { ort, s: await ort.InferenceSession.create(await baixar(MODELOS[nome]), opcoes) };
  })().catch((e) => { delete sessoes[nome]; throw e; });
  return sessoes[nome];
}

// ---------- emap: lido direto do .onnx (é um "initializer" que o modelo não usa, o buff2fs) ----------
// O arquivo é protobuf: ModelProto.graph (campo 7) → GraphProto.initializer (campo 5) → TensorProto
// (dims = 1, float_data = 4, name = 8, raw_data = 9). Depois de lido, fica guardado em .modelos/.
function lerVarint(b, p) {
  let v = 0, mult = 1, byte;
  do { byte = b[p++]; v += (byte & 0x7f) * mult; mult *= 128; } while (byte & 0x80);
  return [v, p];
}
function* campos(b, ini, fim) {
  let p = ini;
  while (p < fim) {
    let chave; [chave, p] = lerVarint(b, p);
    const num = Math.floor(chave / 8), tipo = chave & 7;
    if (tipo === 0) { let v; [v, p] = lerVarint(b, p); yield { num, tipo, v }; }
    else if (tipo === 1) { yield { num, tipo, ini: p, fim: p + 8 }; p += 8; }
    else if (tipo === 5) { yield { num, tipo, ini: p, fim: p + 4 }; p += 4; }
    else if (tipo === 2) { let n; [n, p] = lerVarint(b, p); yield { num, tipo, ini: p, fim: p + n }; p += n; }
    else throw new Error(`protobuf: tipo ${tipo} inesperado`);
  }
}
async function carregarEmap() {
  if (emap) return emap;
  const cache = path.join(PASTA, 'troca-emap.bin');
  if (fs.existsSync(cache) && fs.statSync(cache).size === 512 * 512 * 4) {
    const b = fs.readFileSync(cache);
    return (emap = new Float32Array(b.buffer, b.byteOffset, 512 * 512).slice());
  }
  const b = fs.readFileSync(await baixar(MODELOS.inswapper));
  let ultimo = null;
  for (const f of campos(b, 0, b.length)) {
    if (f.num !== 7 || f.tipo !== 2) continue;
    for (const g of campos(b, f.ini, f.fim)) if (g.num === 5 && g.tipo === 2) ultimo = g;
  }
  if (!ultimo) throw new Error('não achei o emap no modelo de troca de rosto');
  let dados = null;
  for (const t of campos(b, ultimo.ini, ultimo.fim)) {
    if (t.num === 9 && t.tipo === 2) dados = new Float32Array(b.buffer.slice(b.byteOffset + t.ini, b.byteOffset + t.fim));
    else if (t.num === 4 && t.tipo === 2) dados = new Float32Array(b.buffer.slice(b.byteOffset + t.ini, b.byteOffset + t.fim));
  }
  if (!dados || dados.length !== 512 * 512) throw new Error('emap do modelo de troca de rosto veio com tamanho errado');
  fs.writeFileSync(cache, Buffer.from(dados.buffer));
  return (emap = dados);
}

// ---------- imagem ----------
/** Imagem → { data (RGB), w, h }, já girada pelo EXIF e sempre com 3 canais. */
async function rgbCru(img) {
  const { data, info } = await sharp(img, { animated: false }).rotate().flatten({ background: '#ffffff' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  if (info.channels === 3) return { data, w: info.width, h: info.height };
  const out = Buffer.alloc(info.width * info.height * 3);
  for (let i = 0; i < info.width * info.height; i++) for (let c = 0; c < 3; c++) out[i * 3 + c] = data[i * info.channels + Math.min(c, info.channels - 1)];
  return { data: out, w: info.width, h: info.height };
}

/** Similaridade (escala + rotação + translação) que leva os pontos `de` para `para` (mínimos quadrados). */
function similaridade(de, para) {
  const n = de.length;
  const md = [0, 0], mp = [0, 0];
  for (let i = 0; i < n; i++) { md[0] += de[i][0] / n; md[1] += de[i][1] / n; mp[0] += para[i][0] / n; mp[1] += para[i][1] / n; }
  let sxx = 0, a = 0, b = 0;
  for (let i = 0; i < n; i++) {
    const x = de[i][0] - md[0], y = de[i][1] - md[1], u = para[i][0] - mp[0], v = para[i][1] - mp[1];
    sxx += x * x + y * y; a += x * u + y * v; b += x * v - y * u;
  }
  a /= sxx; b /= sxx;
  return [a, -b, mp[0] - (a * md[0] - b * md[1]), b, a, mp[1] - (b * md[0] + a * md[1])];
}
function inversa([a, b, c, d, e, f]) {
  const det = a * e - b * d;
  return [e / det, -b / det, (b * f - c * e) / det, -d / det, a / det, (c * d - a * f) / det];
}

/** Recorte alinhado (lado x lado, RGB 0-255 em Float32) de `img` pela transformação M (imagem → recorte). */
function recortar(img, M, lado) {
  const [a, b, c, d, e, f] = inversa(M);
  const out = new Float32Array(lado * lado * 3);
  for (let y = 0; y < lado; y++) for (let x = 0; x < lado; x++) {
    const sx = a * x + b * y + c, sy = d * x + e * y + f;
    const o = (y * lado + x) * 3;
    amostrar(img.data, img.w, img.h, sx, sy, out, o);
  }
  return out;
}
/** Bilinear de uma imagem RGB (Buffer ou Float32Array); fora da imagem = preto. */
function amostrar(dados, w, h, sx, sy, out, o) {
  const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
  for (let ch = 0; ch < 3; ch++) {
    let v = 0;
    for (const [dx, dy, p] of [[0, 0, (1 - fx) * (1 - fy)], [1, 0, fx * (1 - fy)], [0, 1, (1 - fx) * fy], [1, 1, fx * fy]]) {
      const xx = x0 + dx, yy = y0 + dy;
      if (p && xx >= 0 && yy >= 0 && xx < w && yy < h) v += dados[(yy * w + xx) * 3 + ch] * p;
    }
    out[o + ch] = v;
  }
}

/** Planar CHW normalizado, para o ONNX. */
function chw(px, lado, norm) {
  const n = lado * lado, t = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) t[c * n + i] = norm(px[i * 3 + c]);
  return t;
}

/**
 * Cola de volta na imagem (alterando `img.data`) um recorte alinhado `rosto` (lado x lado, RGB 0-255)
 * que foi tirado com M. A máscara deixa uma margem e esfuma a borda: só o miolo do rosto muda.
 */
function colar(img, rosto, lado, M, { margem = 0.08, esfumado = 0.12, mistura = 1, mascara = null } = {}) {
  const inv = inversa(M);
  // Caixa do recorte na imagem inteira (só passa por esses pixels).
  const cantos = [[0, 0], [lado, 0], [0, lado], [lado, lado]].map(([x, y]) => [inv[0] * x + inv[1] * y + inv[2], inv[3] * x + inv[4] * y + inv[5]]);
  const x0 = Math.max(0, Math.floor(Math.min(...cantos.map((p) => p[0])))), x1 = Math.min(img.w - 1, Math.ceil(Math.max(...cantos.map((p) => p[0]))));
  const y0 = Math.max(0, Math.floor(Math.min(...cantos.map((p) => p[1])))), y1 = Math.min(img.h - 1, Math.ceil(Math.max(...cantos.map((p) => p[1]))));
  const amostra = new Float32Array(3);
  const m = margem * lado, e = esfumado * lado;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const u = M[0] * x + M[1] * y + M[2], v = M[3] * x + M[4] * y + M[5];
    if (u < 0 || v < 0 || u > lado - 1 || v > lado - 1) continue;
    let alfa = Math.min(1, Math.max(0, (Math.min(u, v, lado - 1 - u, lado - 1 - v) - m) / e));
    if (mascara) alfa *= mascara[Math.round(v) * lado + Math.round(u)];
    alfa *= mistura;
    if (alfa <= 0) continue;
    amostrar(rosto, lado, lado, u, v, amostra, 0);
    const o = (y * img.w + x) * 3;
    for (let c = 0; c < 3; c++) img.data[o + c] = Math.round(img.data[o + c] * (1 - alfa) + amostra[c] * alfa);
  }
}

// ---------- modelos ----------
/** SCRFD: rostos [{ caixa: [x0,y0,x1,y1], pontos: [[x,y] x5], nota }], do maior para o menor. */
async function acharRostos(img) {
  const achados = await detectar(img, 0);
  // Selfie bem de perto (o rosto encosta na borda): o detector não acha. Tenta com uma margem em volta.
  return achados.length ? achados : detectar(img, 0.4);
}

async function detectar(img, folga) {
  const { ort, s } = await sessao('deteccao');
  const L = LADO_DETECCAO;
  const fx = Math.round(img.w * folga), fy = Math.round(img.h * folga);
  const W = img.w + 2 * fx, H = img.h + 2 * fy;
  const esc = Math.min(L / W, L / H);
  const nw = Math.max(1, Math.round(W * esc)), nh = Math.max(1, Math.round(H * esc));
  const peq = await sharp(img.data, { raw: { width: img.w, height: img.h, channels: 3 } })
    .extend({ top: fy, bottom: fy, left: fx, right: fx, background: '#000000' }).raw().toBuffer()
    .then((b) => sharp(b, { raw: { width: W, height: H, channels: 3 } }).resize(nw, nh, { fit: 'fill' }).raw().toBuffer());
  // Imagem no canto de cima à esquerda de um quadro preto de 640x640 (igual ao insightface).
  const px = new Float32Array(L * L * 3);
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) for (let c = 0; c < 3; c++) px[(y * L + x) * 3 + c] = peq[(y * nw + x) * 3 + c];
  const saida = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', chw(px, L, (v) => (v - 127.5) / 128), [1, 3, L, L]) });
  const outs = s.outputNames.map((n) => saida[n].data);
  const achados = [];
  [8, 16, 32].forEach((passo, i) => {
    const notas = outs[i], caixas = outs[i + 3], pts = outs[i + 6];
    const g = L / passo;
    for (let k = 0; k < notas.length; k++) {
      if (notas[k] < 0.5) continue;
      const celula = Math.floor(k / 2), cx = (celula % g) * passo, cy = Math.floor(celula / g) * passo;
      const d = [0, 1, 2, 3].map((j) => caixas[k * 4 + j] * passo);
      achados.push({
        nota: notas[k],
        caixa: [(cx - d[0]) / esc - fx, (cy - d[1]) / esc - fy, (cx + d[2]) / esc - fx, (cy + d[3]) / esc - fy],
        pontos: [0, 1, 2, 3, 4].map((j) => [(cx + pts[k * 10 + j * 2] * passo) / esc - fx, (cy + pts[k * 10 + j * 2 + 1] * passo) / esc - fy]),
      });
    }
  });
  // Tira as caixas repetidas do mesmo rosto (NMS 0.4).
  achados.sort((a, b) => b.nota - a.nota);
  const area = (c) => Math.max(0, c[2] - c[0]) * Math.max(0, c[3] - c[1]);
  const ficam = [];
  for (const a of achados) {
    if (ficam.some((b) => {
      const i = area([Math.max(a.caixa[0], b.caixa[0]), Math.max(a.caixa[1], b.caixa[1]), Math.min(a.caixa[2], b.caixa[2]), Math.min(a.caixa[3], b.caixa[3])]);
      return i / (area(a.caixa) + area(b.caixa) - i) > 0.4;
    })) continue;
    ficam.push(a);
  }
  return ficam.sort((a, b) => area(b.caixa) - area(a.caixa));
}

/** ArcFace: identidade (512 números, norma 1) do rosto. */
async function identidade(img, rosto) {
  const { ort, s } = await sessao('arcface');
  const M = similaridade(rosto.pontos, PONTOS_ARCFACE);
  const px = recortar(img, M, 112);
  const saida = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', chw(px, 112, (v) => (v - 127.5) / 127.5), [1, 3, 112, 112]) });
  const emb = Float32Array.from(saida[s.outputNames[0]].data);
  const n = Math.hypot(...emb) || 1;
  return emb.map((v) => v / n);
}

/** inswapper: redesenha o rosto da base com a identidade nova; devolve o recorte 128 e a transformação. */
async function redesenhar(img, rosto, id) {
  const { ort, s } = await sessao('inswapper');
  const E = await carregarEmap();
  const lat = new Float32Array(512);
  for (let j = 0; j < 512; j++) { let v = 0; for (let i = 0; i < 512; i++) v += id[i] * E[i * 512 + j]; lat[j] = v; }
  const n = Math.hypot(...lat) || 1;
  for (let j = 0; j < 512; j++) lat[j] /= n;
  const M = similaridade(rosto.pontos, PONTOS_ARCFACE.map(([x, y]) => [x * 128 / 112, y * 128 / 112]));
  const px = recortar(img, M, 128);
  const saida = await s.run({
    target: new ort.Tensor('float32', chw(px, 128, (v) => v / 255), [1, 3, 128, 128]),
    source: new ort.Tensor('float32', lat, [1, 512]),
  });
  const o = saida.output.data, N = 128 * 128;
  const rgb = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.min(255, Math.max(0, o[c * N + i] * 255));
  return { rgb, M };
}

/** GFPGAN: rosto nítido (recorte FFHQ 512) do rosto que já está na imagem. */
async function nitidez(img, rosto) {
  const { ort, s } = await sessao('gfpgan');
  const M = similaridade(rosto.pontos, PONTOS_FFHQ.map(([x, y]) => [x * 512, y * 512]));
  const px = recortar(img, M, 512);
  const saida = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', chw(px, 512, (v) => (v / 255 - 0.5) / 0.5), [1, 3, 512, 512]) });
  const o = saida[s.outputNames[0]].data, N = 512 * 512;
  const rgb = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.min(255, Math.max(0, (o[c * N + i] + 1) * 127.5));
  return { rgb, M };
}

/**
 * Troca o rosto da pessoa da imagem base pelo rosto da pessoa da imagem nova. O resto fica igual.
 * @param {Buffer} base imagem onde a pessoa vai ser trocada
 * @param {Buffer} nova imagem com a pessoa que entra no lugar
 * @param {{todos?: boolean}} [opcoes] todos = troca todos os rostos da base (senão, só o maior)
 * @returns {Promise<{ imagem: Buffer, rostos: number, trocados: number }>} JPEG
 */
export function trocarRosto(base, nova, { todos = false } = {}) {
  const tarefa = fila.then(async () => {
    const imgBase = await rgbCru(base);
    const imgNova = await rgbCru(nova);
    const naBase = await acharRostos(imgBase);
    if (!naBase.length) throw new Error('não achei nenhum rosto na imagem base (a que tem a pessoa a ser trocada)');
    const naNova = await acharRostos(imgNova);
    if (!naNova.length) throw new Error('não achei nenhum rosto na imagem nova (a da pessoa que entra no lugar)');
    const lado = (r) => Math.min(r.caixa[2] - r.caixa[0], r.caixa[3] - r.caixa[1]);
    if (lado(naNova[0]) < 24) throw new Error('o rosto da imagem nova é pequeno demais para trocar com qualidade; manda uma foto mais de perto');
    const id = await identidade(imgNova, naNova[0]);
    // Só o maior rosto (a pessoa principal), ou todos os que não são minúsculos.
    const alvos = todos ? naBase.filter((r) => lado(r) >= 16) : naBase.slice(0, 1);
    for (const r of alvos) {
      const t = await redesenhar(imgBase, r, id);
      colar(imgBase, t.rgb, 128, t.M, { margem: 0.06, esfumado: 0.14 });
      // Rosto grande na foto: o recorte de 128 px fica borrado; o GFPGAN devolve os detalhes (80%).
      if (lado(r) > 48) {
        try {
          const g = await nitidez(imgBase, r);
          colar(imgBase, g.rgb, 512, g.M, { margem: 0.1, esfumado: 0.15, mistura: 0.8 });
        } catch { /* sem nitidez: fica o rosto trocado mesmo */ }
      }
    }
    const imagem = await sharp(imgBase.data, { raw: { width: imgBase.w, height: imgBase.h, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
    return { imagem, rostos: naBase.length, trocados: alvos.length };
  });
  fila = tarefa.catch(() => {});
  tarefa.finally(liberarDepois).catch(() => {});
  return tarefa;
}

// Os modelos ocupam ~2 GB de memória: sem uso por 2 min, libera (o gerador de imagem precisa dela).
let timerLiberar = null;
function liberarDepois() {
  clearTimeout(timerLiberar);
  timerLiberar = setTimeout(async () => {
    for (const [nome, p] of Object.entries(sessoes)) {
      delete sessoes[nome];
      try { await (await p).s.release(); } catch { /* já liberada */ }
    }
  }, 2 * 60_000);
  timerLiberar.unref?.();
}

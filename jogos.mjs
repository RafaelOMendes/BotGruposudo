// TEMPORÁRIO (só a rodada de 02/12/2026): acompanha 3 jogos pelo placar da ESPN e manda no grupo cada
// gol, gol anulado, expulsão, intervalo, 2º tempo e fim. Para sozinho quando os jogos acabam.
import fs from 'node:fs';

const URL_PLACAR = 'https://site.api.espn.com/apis/site/v2/sports/soccer/bra.1/scoreboard?dates=20261202';
const FIM = Date.parse('2026-12-03T03:00:00-03:00'); // depois disso não roda mais, aconteça o que acontecer
const INTERVALO_MS = 15_000;
// Placar (casa, fora) de quando o Rafa pediu: o que mudou desde então é avisado.
const inicial = (casa, fora) => ({ gols: [casa, fora], vermelhos: [0, 0], fase: 1 });
const INICIO = { 401841340: inicial(0, 1), 401841347: inicial(0, 0), 401841346: inicial(3, 0) };

const FASES = { STATUS_FIRST_HALF: 1, STATUS_HALFTIME: 2, STATUS_SECOND_HALF: 3 };
const faseDe = (tipo) => (tipo.state === 'post' ? 4 : FASES[tipo.name] || 0);
const AVISO_FASE = { 2: '⏸️ Intervalo', 3: '▶️ Começou o 2º tempo', 4: '🏁 Fim de jogo' };

/** Compara o jogo da ESPN com o que já foi avisado. `espera` guarda quantas leituras uma mudança já aguardou. */
export function novidades(evento, antes, espera) {
  const c = evento.competitions[0];
  const times = ['home', 'away'].map((lado) => c.competitors.find((t) => t.homeAway === lado));
  const nome = (i) => times[i].team.displayName;
  const lances = (i, filtro) => (c.details || []).filter((d) => filtro(d) && String(d.team?.id) === String(times[i].team.id));
  const quem = (d) => {
    const jogador = d?.athletesInvolved?.[0]?.displayName;
    return [jogador, d?.clock?.displayValue].filter(Boolean).join(', ');
  };
  const aguardar = (chave, vezes) => (espera[chave] = (espera[chave] || 0) + 1) <= vezes;
  const depois = structuredClone(antes);
  const linhas = [];

  for (const i of [0, 1]) {
    const gols = Number(times[i].score);
    if (!Number.isInteger(gols) || gols === antes.gols[i]) { delete espera[`gol${i}`]; continue; }
    const feitos = lances(i, (d) => d.scoringPlay && !d.shootout);
    // Gol novo: espera um pouco o nome de quem fez. Placar que diminuiu: confirma antes de dizer que anulou.
    if (gols > antes.gols[i] ? feitos.length < gols && aguardar(`gol${i}`, 2) : aguardar(`gol${i}`, 1)) continue;
    delete espera[`gol${i}`];
    if (gols < antes.gols[i]) linhas.push(`❌ Gol anulado: ${nome(i)}`);
    for (let n = antes.gols[i]; n < gols; n++) {
      const d = feitos[n];
      const extra = d?.ownGoal ? ' (contra)' : d?.penaltyKick ? ' (pênalti)' : '';
      linhas.push(`⚽ Gol: ${nome(i)}!${quem(d) ? ` ${quem(d)}` : ''}${extra}`);
    }
    depois.gols[i] = gols;
  }

  for (const i of [0, 1]) {
    const expulsos = lances(i, (d) => d.redCard);
    for (const d of expulsos.slice(antes.vermelhos[i])) linhas.push(`🟥 Expulso: ${quem(d) || 'jogador'} (${nome(i)})`);
    depois.vermelhos[i] = Math.max(antes.vermelhos[i], expulsos.length);
  }

  const fase = faseDe(c.status.type);
  // Com gol ainda aguardando confirmação, o intervalo/fim espera junto (para sair com o placar certo).
  if (fase > antes.fase && !espera.gol0 && !espera.gol1) {
    linhas.push(AVISO_FASE[fase]);
    depois.fase = fase;
  }
  const placar = `*${nome(0)} ${depois.gols[0]} x ${depois.gols[1]} ${nome(1)}*`;
  return { depois, texto: linhas.length ? `${placar}\n${linhas.join('\n')}` : '' };
}

export function acompanharJogos({ arquivo, enviar, log }) {
  if (Date.now() > FIM) return;
  let estado = INICIO;
  try { estado = JSON.parse(fs.readFileSync(arquivo, 'utf8')); } catch { /* primeira vez */ }
  const esperas = {};
  let falhou = false;

  async function rodada() {
    const r = await fetch(URL_PLACAR, { signal: AbortSignal.timeout(12_000) });
    if (!r.ok) throw new Error(`ESPN ${r.status}`);
    const { events = [] } = await r.json();
    const novo = { ...estado };
    const textos = [];
    for (const id of Object.keys(estado)) {
      const ev = events.find((e) => e.id === id);
      if (!ev) continue;
      const { depois, texto } = novidades(ev, estado[id], (esperas[id] ||= {}));
      novo[id] = depois;
      if (texto) textos.push(texto);
    }
    if (!textos.length) return;
    // Tudo o que mudou nesta leitura vai numa mensagem só. Sem conexão: não salva, tenta na próxima.
    if (!(await enviar(textos.join('\n\n')))) return;
    estado = novo;
    fs.writeFileSync(arquivo, JSON.stringify(estado));
    log(`Jogos: avisei no grupo: "${textos.join(' | ').replace(/\n/g, ' ')}"`);
  }

  async function ciclo() {
    if (Date.now() > FIM || Object.values(estado).every((j) => j.fase === 4)) { log('Jogos: acabou o acompanhamento.'); return; }
    try { await rodada(); falhou = false; } catch (e) {
      if (!falhou) log(`Jogos: não deu para ler/mandar o placar (${e.message}); sigo tentando.`);
      falhou = true;
    }
    setTimeout(ciclo, INTERVALO_MS);
  }
  log(`Jogos: acompanhando ${Object.keys(estado).length} jogo(s) de hoje.`);
  ciclo();
}

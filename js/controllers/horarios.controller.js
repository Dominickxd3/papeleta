(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const REFRESCO_MS = 60 * 1000; // actualizacion automatica cada minuto
  const state = {
    rows: [],
    vista: 'detalle',
    todos: false,
    cargando: false,
    pagina: 1,
    porPagina: 10,
    ultimaCarga: null,
    orden: { campo: 'Trabajador', dir: 'asc' },
    panel: { dni: null, filtro: '' },
    saldos: new Map(), // saldo anterior por trabajador (desde el corte)
    saldosTodos: null, // pestaña Saldos: saldo acumulado de todos
    saldosFiltro: '', // '' | 'favor' | 'debe'
    saldosOrden: 'mayor' // 'mayor' | 'nombre'
  };

  // ---------- utilidades ----------
  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  const hora = (v) => String(v || '').trim();
  const num = (v) => Number(v || 0) || 0;

  function numero(value, decimales = 0) {
    return num(value).toLocaleString('es-PE', { minimumFractionDigits: decimales, maximumFractionDigits: decimales });
  }

  function minutosTexto(m) {
    const total = Math.round(num(m));
    if (total < 60) return `${total} min`;
    const h = Math.floor(total / 60);
    const r = total % 60;
    return r ? `${h} h ${r} min` : `${h} h`;
  }

  const plural = (n, uno, varios) => `${numero(n)} ${n === 1 ? uno : varios}`;

  function isoLocal(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function fechaPartes(iso) {
    const [y, m, d] = String(iso || '').split('-').map(Number);
    if (!y) return { corta: esc(iso), dia: '' };
    const fecha = new Date(y, m - 1, d);
    const dia = fecha.toLocaleDateString('es-PE', { weekday: 'long' });
    return {
      corta: `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`,
      dia: dia.charAt(0).toUpperCase() + dia.slice(1)
    };
  }

  // "07 diciembre" / "Sábado, 5 de diciembre de 2026"
  function fechaLarga(iso) {
    const [y, m, d] = String(iso || '').split('-').map(Number);
    if (!y) return { dm: esc(iso), completa: esc(iso) };
    const f = new Date(y, m - 1, d);
    const mes = f.toLocaleDateString('es-PE', { month: 'long' });
    const completa = f.toLocaleDateString('es-PE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    return { dm: `${String(d).padStart(2, '0')} ${mes}`, completa: completa.charAt(0).toUpperCase() + completa.slice(1) };
  }

  const CONECTORES = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e', 'en', 'a', 'al', 'para', 'por', 'con']);

  // "AUXILIAR DE DESARROLLO DE PRODUCTOS" -> "Auxiliar de Desarrollo de Productos"
  function tipoTitulo(texto) {
    return String(texto || '').toLowerCase().split(/\s+/).filter(Boolean)
      .map((p, i) => (i > 0 && CONECTORES.has(p)) ? p : p.charAt(0).toUpperCase() + p.slice(1))
      .join(' ');
  }

  // "CITA MEDICA" -> "Cita medica"
  function tipoOracion(texto) {
    const t = String(texto || '').trim().toLowerCase();
    return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
  }

  function fillTopbarUser() {
    try {
      const u = JSON.parse(localStorage.getItem('usuario') || 'null');
      if (!u) return;
      const rol = String(u.rol || u.Rol || '').toUpperCase() === 'USUARIO_ERP' ? 'USUARIO' : (u.rol || u.Rol || '');
      if ($('userName')) $('userName').textContent = u.nombre || u.NombreCompleto || 'Usuario';
      if ($('userRole')) $('userRole').textContent = rol;
    } catch {
      /* sin usuario guardado */
    }
  }

  // ---------- reglas ----------
  const esHoy = (r) => r.Fecha === isoLocal(new Date());
  // Hoy y todavía no llega su hora de salida: aún puede marcar.
  function enTurno(r) {
    if (!esHoy(r)) return false;
    const salida = aMinutos(r.HoraSalidaProgramada);
    if (salida == null || Number.isNaN(salida)) return false;
    const ahora = new Date();
    return ahora.getHours() * 60 + ahora.getMinutes() < salida;
  }
  // Vacaciones: registradas en SIGA o en una papeleta con rango de vacaciones.
  // Un dia de vacaciones no cuenta como falta, tardanza, salida ni tiempo extra.
  const esVacaciones = (r) => r.Vacaciones === 'SI';
  const esTarde = (r) => !esVacaciones(r) && num(r.CantidadMarcas) > 1 && num(r.MinutosTarde) > 0;
  // Ajuste manual (ADMIN / RRHH): falta justificada no cuenta como "sin marcas".
  const faltaJustificada = (r) => !esVacaciones(r) && r.SinMarcas === 'SI' && !!(r.Ajuste && r.Ajuste.NoContarFalta);
  const esSinMarca = (r) => !esVacaciones(r) && r.SinMarcas === 'SI' && !faltaJustificada(r);
  const tienePapeleta = (r) => num(r.CantidadPapeletas) > 0;
  const saleAntes = (r) => !esVacaciones(r) && salidaAntesNeta(r) > 0 && num(r.CantidadMarcas) > 1;

  const aMinutos = (hhmm) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(hora(hhmm));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };

  // Desde el 01/11/2026, en estas areas el tiempo extra solo cuenta si sale
  // MAS de 10 min despues de su hora de salida (07:00-16:00: despues de las
  // 16:10). Si pasa ese limite, cuenta completo desde su hora de salida.
  // Las demas areas cuentan el extra desde el primer minuto.
  const EXTRA_TOLERANCIA_MIN = 10;
  const EXTRA_TOLERANCIA_DESDE = '2026-11-01';
  const EXTRA_TOLERANCIA_AREAS = new Set([
    'COM DESARROLLO DE PRODUCTO - 2020',
    'COM PRODUCCION - 2020',
    'COM REPROCESO - 2019'
  ]);

  const aplicaToleranciaExtra = (r) => String(r.Fecha || '') >= EXTRA_TOLERANCIA_DESDE &&
    EXTRA_TOLERANCIA_AREAS.has(String(r.AreaERP || '').trim().toUpperCase());

  // Tiempo extra que cuenta a favor. En las 3 areas solo cuenta si un jefe lo aprobo.
  function minutosExtra(r) {
    return extraPorAprobar(r) ? 0 : minutosExtraTolerado(r);
  }

  // Minutos que se quedo despues de su hora de salida (con la tolerancia de las 3 areas).
  function minutosExtraTolerado(r) {
    const extra = minutosExtraBruto(r);
    if (extra && extra <= EXTRA_TOLERANCIA_MIN && aplicaToleranciaExtra(r)) return 0;
    return extra;
  }

  // Desarrollo de producto, Produccion y Reproceso: el extra espera aprobacion.
  const extraAprobado = (r) => !!(r.Ajuste && r.Ajuste.ExtraAprobado);
  const requiereAprobarExtra = (r) => aplicaToleranciaExtra(r) && minutosExtraTolerado(r) > 0;
  const extraPorAprobar = (r) => requiereAprobarExtra(r) && !extraAprobado(r);

  function minutosExtraBruto(r) {
    if (esVacaciones(r) || num(r.CantidadMarcas) < 2) return 0;
    if (r.Ajuste && r.Ajuste.NoContarExtra) return 0;
    if (tienePapeleta(r) && tieneCompensacionHastaFin(r)) return 0;
    const ultima = aMinutos(r.UltimaMarca);
    const salida = aMinutos(r.HoraSalidaProgramada);
    const entrada = aMinutos(r.HoraEntradaProgramada);
    if (ultima === null || salida === null) return 0;
    if (entrada !== null && salida <= entrada) return 0; // turnos que cruzan medianoche: no se calcula
    return Math.max(0, ultima - salida - minutosPagadosAparte(r));
  }

  // Horas extra pagadas aparte (ajuste): la parte del rango que cae despues de
  // su hora de salida no suma a su saldo, porque se paga por separado.
  function minutosPagadosAparte(r) {
    const a = r.Ajuste;
    if (!a || !a.PagoExtraDesde || !a.PagoExtraHasta || num(r.CantidadMarcas) < 2) return 0;
    const ultima = aMinutos(r.UltimaMarca);
    const salida = aMinutos(r.HoraSalidaProgramada);
    const d = aMinutos(a.PagoExtraDesde);
    const h = aMinutos(a.PagoExtraHasta);
    if ([ultima, salida, d, h].some((x) => x === null) || ultima <= salida) return 0;
    return Math.max(0, Math.min(h, ultima) - Math.max(d, salida));
  }
  const tieneExtra = (r) => minutosExtra(r) > 0;

  // Horas a favor usadas ese dia (ajuste manual): salio antes cubriendo el
  // tiempo con su saldo acumulado. Esos minutos se restan del saldo.
  // Si no hay ajuste manual, se usa el tramo automatico de vacaciones (ver usoSaldoVacaciones).
  function minutosUsaSaldo(r) {
    const a = r.Ajuste;
    if (!a || !a.UsaSaldoDesde || !a.UsaSaldoHasta) return usoSaldoVacaciones(r).min;
    const d = aMinutos(a.UsaSaldoDesde);
    const h = aMinutos(a.UsaSaldoHasta);
    return d !== null && h !== null && h > d ? h - d : 0;
  }

  // Papeleta "1/2 dia a cuenta de vacaciones" hasta fin de turno: si salio
  // antes de la hora de la papeleta, ese tramo (p. ej. 09:32 a 11:00) se toma
  // de sus horas a favor (compensacion), no se cuenta como salida anticipada.
  const esTramoVacaciones = (tipo) => /vacaci/i.test(String(tipo || '').normalize('NFD').replace(/[̀-ͯ]/g, ''));
  function usoSaldoVacaciones(r) {
    const nada = { min: 0, t: null, U: null, cubre: 0 };
    if (!tienePapeleta(r) || esVacaciones(r) || esSinMarca(r) || (r.Ajuste && r.Ajuste.NoContarSalida)) return nada;
    const E = aMinutos(r.HoraEntradaProgramada);
    const S = aMinutos(r.HoraSalidaProgramada);
    const U = num(r.CantidadMarcas) > 1 ? aMinutos(r.UltimaMarca) : null;
    if (U === null) return nada;
    const t = tramosPapeleta(r).find((x) => esTramoVacaciones(x.tipo) && (E === null || x.s > E) &&
      (S === null || x.s < S) && (x.r === null || (S !== null && x.r >= S)) && U < x.s);
    if (!t) return nada;
    const cubre = creditoBreakSalida(r);
    return { min: fueraTol(Math.max(0, t.s - U - cubre)), t, U, cubre };
  }

  // ---------- control de papeletas contra las marcas ----------
  // Minutos fuera del permiso que se perdonan (0 = sin tolerancia).
  const TOLERANCIA_PAPELETA = 0;
  const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  const fueraTol = (min) => (min > TOLERANCIA_PAPELETA ? min : 0);

  function tramosPapeleta(r) {
    return String(r.TramosPermiso || '').split(';').map((t) => {
      const [rango, tipo] = t.split('|');
      const [a, b] = String(rango || '').split('-');
      return { s: aMinutos(a), r: aMinutos(b), tipo: String(tipo || '').trim() };
    }).filter((t) => t.s !== null);
  }

  // Compensacion: el trabajador sale ahora y repone despues, asi que las
  // horas del permiso se SUMAN a lo que debe. Comision, 1/2 dia a cuenta de
  // vacaciones y otros tipos NO se descuentan (el tiempo queda justificado).
  const esCompensacion = (tipo) => /^compensaci/i.test(String(tipo || '').normalize('NFD').replace(/[̀-ͯ]/g, ''));

  function horarioOriginal(r) {
    const [entrada, salida] = String(r.Ajuste?.HorarioOriginal || '').split('-').map(aMinutos);
    return { entrada: entrada ?? null, salida: salida ?? null };
  }

  function finCompensaConHorarioOriginal(r) {
    const corregida = aMinutos(r.HoraSalidaProgramada);
    const { salida } = horarioOriginal(r);
    return corregida !== null && salida !== null && salida > corregida &&
      tramosPapeleta(r).some((t) => esCompensacion(t.tipo) && t.s === corregida && (t.r === null || t.r >= salida));
  }

  function tieneCompensacionHastaFin(r) {
    const corregida = aMinutos(r.HoraSalidaProgramada);
    const fin = finCompensaConHorarioOriginal(r) ? horarioOriginal(r).salida : corregida;
    return fin !== null && tramosPapeleta(r).some((t) =>
      esCompensacion(t.tipo) && t.s < fin && (t.r === null || t.r >= fin));
  }

  // Hora de break de la jornada.
  const BREAK_HORA_MIN = 60;

  // Si no tomó break y salió antes de la hora de su papeleta "hasta fin de
  // turno", la hora de break cubre esa salida (p. ej. permiso desde 14:00,
  // salió 13:05 sin break: los 55 min quedan cubiertos).
  // Hora de break dentro de un tramo que no trabajó (desde U hasta fin).
  // El break es tiempo no laborado: si no marcó break, se resta solo la parte del
  // horario de break (12:00 a 15:00, máximo 1 h) que cae en ese tramo.
  // Ej.: turno 08:00-17:00, salió 12:07 -> debe 3 h 53 min (no 4 h 53 min).
  // Salió 16:53 -> debe 7 min (el break ya pasó). Salió 09:32 con vacación
  // desde 11:00 -> 1 h 28 min (el tramo termina antes del break).
  const INICIO_BREAK = 12 * 60;
  const FIN_BREAK = 15 * 60;
  function creditoBreakTramo(r, U, fin) {
    if (U === null || fin === null || fin <= U) return 0;
    if (HorariosMarcaciones.analizar(r).sinMarcasBreak !== true) return 0;
    const E = aMinutos(r.HoraEntradaProgramada);
    const S = aMinutos(r.HoraSalidaProgramada);
    if (E === null || S === null || S <= E || !(E < INICIO_BREAK && S > INICIO_BREAK)) return 0;
    return Math.max(0, Math.min(BREAK_HORA_MIN, Math.min(fin, FIN_BREAK) - Math.max(U, INICIO_BREAK)));
  }

  // Salida antes de hora sin contar la hora de break que no tomó.
  function salidaAntesNeta(r) {
    const bruto = num(r.MinutosSalidaAntes);
    if (bruto <= 0 || num(r.CantidadMarcas) < 2) return bruto;
    const S = aMinutos(r.HoraSalidaProgramada);
    const U = aMinutos(r.UltimaMarca);
    return Math.max(0, bruto - creditoBreakTramo(r, U, S));
  }

  function creditoBreakSalida(r) {
    if (!tienePapeleta(r) || esVacaciones(r) || (r.Ajuste && r.Ajuste.NoContarSalida)) return 0;
    if (HorariosMarcaciones.analizar(r).sinMarcasBreak !== true) return 0;
    const E = aMinutos(r.HoraEntradaProgramada);
    const S = aMinutos(r.HoraSalidaProgramada);
    const U = num(r.CantidadMarcas) > 1 ? aMinutos(r.UltimaMarca) : null;
    if (U === null) return 0;
    const t = tramosPapeleta(r).find((x) => (E === null || x.s > E) && (S === null || x.s < S) &&
      (x.r === null || (S !== null && x.r >= S)) && U < x.s);
    return t ? creditoBreakTramo(r, U, t.s) : 0;
  }

  function compensacionDia(r) {
    const res = { minutos: 0, tramos: [], breakNoUsado: 0, breakPorRevisar: false };
    if (!tienePapeleta(r) || esVacaciones(r)) return res;
    const E = aMinutos(r.HoraEntradaProgramada);
    const S = aMinutos(r.HoraSalidaProgramada);
    const original = horarioOriginal(r);
    const marcas = HorariosMarcaciones.analizar(r);
    tramosPapeleta(r).forEach((t) => {
      if (!esCompensacion(t.tipo)) return;
      const salidaOriginal = finCompensaConHorarioOriginal(r) && t.s === S &&
        (t.r === null || t.r >= original.salida);
      const limite = salidaOriginal ? original.salida : S;
      const entrada = salidaOriginal ? original.entrada ?? E : E;
      const ini = entrada !== null ? Math.max(t.s, entrada) : t.s;
      let fin = t.r !== null ? t.r : limite;
      if (fin === null) return;
      if (limite !== null) fin = Math.min(fin, limite);
      const bruto = Math.max(0, fin - ini);
      const salidaAnticipada = bruto > 0 && entrada !== null && t.s > entrada &&
        (t.r === null || (limite !== null && t.r >= limite));
      // Sin marcas de break: no tomó break. La hora de break primero cubre lo
      // que salió antes del permiso (ver evaluarDia) y el resto se resta aquí.
      const sinBreak = marcas.sinMarcasBreak === true;
      const disponible = Math.max(0, BREAK_HORA_MIN - creditoBreakSalida(r));
      const breakNoUsado = salidaAnticipada && sinBreak && !res.breakNoUsado ? Math.min(disponible, bruto) : 0;
      if (salidaAnticipada && !sinBreak && !marcas.antesDelBreak && marcas.estado !== 'porOrden') res.breakPorRevisar = true;
      res.breakNoUsado += breakNoUsado;
      const min = bruto - breakNoUsado;
      if (bruto) res.tramos.push(`${hhmm(t.s)} a ${t.r !== null ? hhmm(t.r) : 'fin de turno'}`);
      if (min) {
        res.minutos += min;
      }
    });
    return res;
  }

  // Devuelve cuanto se debe ese dia (tardanza, salida y permisos con retorno)
  // y notas que explican como se cumplio cada papeleta.
  function evaluarDia(r) {
    const tarde = esTarde(r) ? num(r.MinutosTarde) : 0;
    const antes = saleAntes(r) ? salidaAntesNeta(r) : 0;
    const ev = { tarde: tarde, salida: antes, permiso: 0, justificado: 0, notas: [] };
    if (num(r.CantidadMarcas) === 1) {
      ev.notas.push({ ok: false, txt: HorariosMarcaciones.analizar(r).jornadaMotivo });
      return ev;
    }
    if (!tienePapeleta(r) || esSinMarca(r) || esVacaciones(r)) return ev;

    const E = aMinutos(r.HoraEntradaProgramada);
    const S = aMinutos(r.HoraSalidaProgramada);
    const P = aMinutos(r.PrimeraMarca || r.Marca1);
    const U = num(r.CantidadMarcas) > 1 ? aMinutos(r.UltimaMarca) : null;
    const marcas = [r.Marca1, r.Marca2, r.Marca3, r.Marca4, r.Marca5, r.Marca6, r.Marca7, r.Marca8]
      .map(aMinutos).filter((m) => m !== null);
    const intermedias = marcas.slice(1, U !== null ? -1 : undefined);

    tramosPapeleta(r).forEach((t) => {
      const desde = E !== null && t.s <= E;
      const finTurno = t.r === null || (S !== null && t.r >= S);

      if (desde && finTurno) { // permiso de todo el dia
        ev.tarde = 0; ev.salida = 0;
        ev.notas.push({ ok: true, txt: `Permiso de todo el día (${hhmm(t.s)} a fin de turno)` });
      } else if (desde) { // permiso de entrada: puede llegar hasta t.r
        if (tarde) {
          ev.tarde = fueraTol(Math.max(0, P - Math.max(E, t.r)));
          ev.notas.push(ev.tarde
            ? { ok: false, txt: `Permiso hasta ${hhmm(t.r)}, pero entró ${hhmm(P)}: ${minutosTexto(ev.tarde)} después del permiso` }
            : { ok: true, txt: `Tardanza cubierta (permiso hasta ${hhmm(t.r)}, entró ${hhmm(P)})` });
        }
      } else if (finTurno) { // permiso de salida hasta fin de turno
        if (esCompensacion(t.tipo) && t.s === S && finCompensaConHorarioOriginal(r) &&
          (t.r === null || t.r >= horarioOriginal(r).salida)) {
          ev.notas.push({ ok: true, txt: `Permiso desde ${hhmm(t.s)} hasta el fin de la jornada original (${hhmm(horarioOriginal(r).salida)})` });
          return;
        }
        if (S !== null && t.s >= S) { // despues del turno: no cubre nada del horario
          ev.notas.push({ ok: false, txt: `Papeleta desde ${hhmm(t.s)}: es después de su salida (${hhmm(S)}), no cubre su horario` });
          return;
        }
        if (U === null) {
          if (!esHoy(r)) ev.notas.push({ ok: false, txt: `Permiso desde ${hhmm(t.s)}, pero no marcó su salida` });
          return;
        }
        if (U < t.s && r.Ajuste && r.Ajuste.NoContarSalida) {
          ev.salida = 0;
          ev.notas.push({ ok: true, txt: `Salió ${hhmm(U)} con permiso desde ${hhmm(t.s)}: la salida antes no se descuenta (ajuste)` });
        } else if (U < t.s && esTramoVacaciones(t.tipo)) {
          // Ese tramo sale de sus horas a favor (ver usoSaldoVacaciones / minutosUsaSaldo)
          ev.salida = 0;
          const cubre = creditoBreakSalida(r);
          if (cubre) ev.notas.push({ ok: true, txt: `No tomó break: la hora de break cubre ${minutosTexto(cubre)}` });
          const manual = r.Ajuste && r.Ajuste.UsaSaldoDesde && r.Ajuste.UsaSaldoHasta;
          const min = minutosUsaSaldo(r);
          ev.notas.push(manual
            ? { ok: true, txt: `Salió ${hhmm(U)}, antes de su vacación (${hhmm(t.s)}): se usan horas a favor según el ajuste (${minutosTexto(min)})` }
            : { ok: false, txt: `Salió ${hhmm(U)}, antes de su vacación (${hhmm(t.s)}): ${minutosTexto(min)} se toman de sus horas a favor` });
        } else if (U < t.s) {
          const cubre = creditoBreakSalida(r);
          ev.salida = fueraTol(t.s - U - cubre);
          if (cubre) {
            ev.notas.push({ ok: true, txt: `No tomó break: la hora de break cubre ${minutosTexto(cubre)} (permiso desde ${hhmm(t.s)}, salió ${hhmm(U)})` });
          }
          ev.notas.push(ev.salida
            ? { ok: false, txt: `Permiso desde ${hhmm(t.s)}, pero salió ${hhmm(U)}: ${minutosTexto(ev.salida)} antes de lo autorizado${cubre ? ' (después de usar la hora de break)' : ''}` }
            : { ok: true, txt: `Salió ${hhmm(U)} con permiso desde ${hhmm(t.s)}` });
        } else {
          ev.salida = 0;
          ev.notas.push({ ok: true, txt: `Salió ${hhmm(U)} con permiso desde ${hhmm(t.s)}` });
        }
      } else { // permiso con salida y retorno en medio del turno
        const candidatas = intermedias.filter((m) => m >= t.s - 60 && m <= t.r);
        if (!candidatas.length) {
          ev.notas.push({ ok: false, txt: `Permiso ${hhmm(t.s)} a ${hhmm(t.r)}: no marcó la salida ni el regreso` });
          return;
        }
        const out = candidatas.reduce((a, b) => (Math.abs(b - t.s) < Math.abs(a - t.s) ? b : a));
        const ret = marcas.find((m) => m > out);
        const salioAntes = fueraTol(Math.max(0, t.s - out));
        const volvioTarde = ret !== undefined ? fueraTol(Math.max(0, ret - t.r)) : 0;
        ev.permiso += salioAntes + volvioTarde;
        if (ret === undefined) {
          ev.notas.push({ ok: false, txt: `Permiso ${hhmm(t.s)} a ${hhmm(t.r)}: salió ${hhmm(out)} y no marcó el regreso` });
        } else if (salioAntes || volvioTarde) {
          const partes = [];
          if (salioAntes) partes.push(`salió ${minutosTexto(salioAntes)} antes`);
          if (volvioTarde) partes.push(`regresó ${minutosTexto(volvioTarde)} tarde`);
          ev.notas.push({ ok: false, txt: `Permiso ${hhmm(t.s)} a ${hhmm(t.r)}: marcó ${hhmm(out)} y ${hhmm(ret)} (${partes.join(', ')})` });
        } else {
          ev.notas.push({ ok: true, txt: `Permiso ${hhmm(t.s)} a ${hhmm(t.r)} cumplido (marcó ${hhmm(out)} y ${hhmm(ret)})` });
        }
      }
    });

    ev.justificado = Math.max(0, (tarde + antes) - (ev.tarde + ev.salida));
    return ev;
  }

  function balanceTexto(min) {
    if (min > 0) return { texto: `Se le debe ${minutosTexto(min)}`, detalle: 'la empresa le debe tiempo', tono: 'is-ok' };
    if (min < 0) return { texto: `Debe ${minutosTexto(-min)}`, detalle: 'debe tiempo a la empresa', tono: 'is-bad-main' };
    return { texto: 'Sin saldo', detalle: 'no debe ni se le debe', tono: '' };
  }

  function filasFiltradas() {
    const texto = String($('hrBuscar').value || '').trim().toUpperCase();
    const area = $('hrArea').value;
    const filtro = $('hrFiltro').value;
    return state.rows.filter((r) => {
      if (texto && !String(r.Trabajador || '').toUpperCase().includes(texto) && !String(r.DNI || '').includes(texto)) return false;
      if (area && r.AreaERP !== area) return false;
      if (filtro === 'tarde' && !esTarde(r)) return false;
      if (filtro === 'sinmarca' && !esSinMarca(r)) return false;
      if (filtro === 'revisar' && !requiereRevision(r)) return false;
      if (filtro === 'papeleta' && !tienePapeleta(r)) return false;
      if (filtro === 'salida' && !saleAntes(r)) return false;
      if (filtro === 'extra' && !tieneExtra(r)) return false;
      if (filtro === 'vacaciones' && !esVacaciones(r)) return false;
      return true;
    });
  }

  // ---------- piezas visuales ----------
  const nota = (texto) => `<span class="hr-note">${texto}</span>`;

  function celdaTrabajador(nombre, sub) {
    return `
      <div class="hr-worker">
        <span class="hr-avatar" aria-hidden="true"><i class="fa-solid fa-user"></i></span>
        <div>
          <div class="hr-name">${esc(nombre)}</div>
          <div class="hr-sub">${sub}</div>
        </div>
      </div>`;
  }

  function pill(texto, tipo, conPunto = true) {
    return `<span class="hr-pill hr-pill--${tipo}">${conPunto ? '<span class="hr-dot"></span>' : ''}${texto}</span>`;
  }

  // ---------- listado ----------
  function celdaEstado(r) {
    if (esVacaciones(r)) return pill('Vacaciones', 'vac');
    if (faltaJustificada(r)) return pill('Justificado', 'vac');
    if (esSinMarca(r)) return pill('Falta', 'bad');
    if (num(r.CantidadMarcas) < 2) return pill(estadoTexto(r), 'warn');
    if (saleAntes(r)) return pill('Salió antes', 'warn');
    return pill('Asistió', 'ok');
  }

  function marcasTitulo(r) {
    const marcas = HorariosMarcaciones.analizar(r).marcas;
    let t = `Marcas del día: ${marcas.join(', ')}${num(r.CantidadMarcas) > marcas.length ? '…' : ''}`;
    if (num(r.MarcasManuales) > 0) t += ' (incluye marcas manuales)';
    return esc(t);
  }

  function celdaMarcas(r) {
    const b = HorariosMarcaciones.analizar(r);
    if (!b.marcas.length) return nota('No marcó');
    const resto = b.cantidad > b.marcas.length ? `<div class="hr-sub">Se muestran ${b.marcas.length} de ${b.cantidad} marcas</div>` : '';
    const motivo = b.cantidad === 1 ? b.jornadaMotivo : b.estado === 'revisar' ? b.motivo : '';
    const aviso = motivo ? `<div class="hr-sub hr-txt-warn">${esc(motivo)}</div>` : '';
    const repetidas = b.repetidas && b.repetidas.length
      ? `<div class="hr-sub">Repetidas: ${b.repetidas.map(esc).join(', ')} (no cambian la entrada, el break ni la salida)</div>` : '';
    const sinRetorno = b.estado === 'sinRetorno' ? `<div class="hr-sub hr-txt-warn">${esc(b.motivo)}</div>`
      : b.estado === 'sinBreak' ? `<div class="hr-sub">${esc(b.motivo)}</div>` : '';
    return `<span title="${marcasTitulo(r)}">${b.marcas.map(esc).join(' · ')}</span>${resto}${repetidas}${sinRetorno}${aviso}`;
  }

  function celdaEntrada(r) {
    if (esVacaciones(r) && !num(r.CantidadMarcas)) return nota('Vacaciones');
    if (faltaJustificada(r)) return nota('Justificado');
    if (esSinMarca(r)) return nota('No marcó');
    if (num(r.CantidadMarcas) === 1) {
      const j = HorariosMarcaciones.analizar(r);
      return j.entradaJornada
        ? `<span class="hr-time" title="${esc(j.jornadaMotivo)}">${esc(j.entradaJornada)}</span>`
        : j.jornadaEstado === 'revisar' ? nota('Por revisar') : '<span class="hr-txt-warn">No marcó entrada</span>';
    }
    const clase = esTarde(r) ? 'late' : (hora(r.HoraEntradaProgramada) ? 'ok' : '');
    return `<span class="hr-time ${clase}" title="${marcasTitulo(r)}">${esc(hora(r.PrimeraMarca || r.Marca1))}</span>`;
  }

  function celdaSalida(r, { sinExtra = false } = {}) {
    if (esVacaciones(r) && !num(r.CantidadMarcas)) return nota('Vacaciones');
    if (faltaJustificada(r)) return nota('Justificado');
    if (esSinMarca(r)) return nota('No marcó');
    if (num(r.CantidadMarcas) === 1) {
      const j = HorariosMarcaciones.analizar(r);
      return j.salidaJornada
        ? `<span class="hr-time" title="${esc(j.jornadaMotivo)}">${esc(j.salidaJornada)}</span>`
        : j.jornadaEstado === 'revisar' ? nota('Por revisar')
          : enTurno(r) ? nota('En turno') : '<span class="hr-txt-warn">No marcó salida</span>';
    }
    if (!num(r.CantidadMarcas)) return nota('No marcó');
    const clase = saleAntes(r) ? 'late' : '';
    const extra = minutosExtra(r);
    const sub = saleAntes(r)
      ? `<div class="hr-sub">${minutosTexto(salidaAntesNeta(r))} antes</div>`
      : sinExtra ? ''
      : extraPorAprobar(r) ? `<div class="hr-sub hr-txt-pend">+${minutosTexto(minutosExtraTolerado(r))} extra · por aprobar</div>`
        : extra ? `<div class="hr-sub hr-txt-ok">+${minutosTexto(extra)} extra${requiereAprobarExtra(r) ? ' · aprobado' : ''}</div>` : '';
    const pagado = minutosPagadosAparte(r);
    const subPago = pagado && !sinExtra ? `<div class="hr-sub hr-txt-pago">${minutosTexto(pagado)} pagadas aparte</div>` : '';
    return `<span class="hr-time ${clase}" title="${marcasTitulo(r)}">${esc(hora(r.UltimaMarca))}</span>${sub}${subPago}`;
  }

  function filaDetalle(r) {
    const f = fechaPartes(r.Fecha);
    const entrada = hora(r.HoraEntradaProgramada);
    const salida = hora(r.HoraSalidaProgramada);
    const horario = entrada || salida
      ? `<span class="hr-strong">${esc(entrada || '—')} – ${esc(salida || '—')}</span>`
      : nota('Sin horario');
    const feriado = r.Feriado === 'SI' ? '<div class="hr-sub">Feriado</div>' : '';
    const marcas = HorariosMarcaciones.analizar(r);
    const jornada = marcas.cantidad > 1
      ? `<strong>${esc(marcas.entradaJornada || '—')} – ${esc(marcas.salidaJornada || '—')}</strong>`
      : marcas.cantidad === 1
        ? `<strong>${esc(marcas.marcas[0] || '—')}</strong> <span class="hr-sub">· Marca única</span>`
        : nota('Falta');
    const estado = requiereRevision(r) ? pill('Por revisar', 'warn') : celdaEstado(r);
    const evaluacion = evaluarDia(r);
    const novedades = [
      evaluacion.tarde ? `${minutosTexto(evaluacion.tarde)} de tardanza` : esTarde(r) ? 'Tardanza cubierta' : '',
      tienePapeleta(r) ? `Papeleta ${r.NumeroPapeleta || ''}`.trim() : ''
    ].filter(Boolean).map(esc).join(' · ');

    return `
      <tr class="hr-row hr-clickable" data-dni="${esc(r.DNI)}">
        <td data-label="Fecha"><div class="hr-strong">${f.corta}</div><div class="hr-sub">${f.dia}</div></td>
        <td data-label="Trabajador">${celdaTrabajador(r.Trabajador, `${esc(r.DNI)} · ${esc(tipoTitulo(r.Cargo))}`)}</td>
        <td data-label="Jornada"><div><div class="hr-jornada-marca"><span class="hr-sub">Marcado</span> ${jornada}</div><div class="hr-sub">${entrada || salida ? 'Programado: ' : ''}${horario}</div>${feriado}</div></td>
        <td data-label="Break">${celdaBreak(marcas)}</td>
        <td data-label="Estado"><div>${estado}${novedades ? `<div class="hr-sub">${novedades}</div>` : ''}</div></td>
        <td data-label="Historial"><button type="button" class="hr-btn hr-btn--sm" aria-label="Ver historial de ${esc(r.Trabajador)}">Ver historial</button></td>
      </tr>`;
  }

  // Un solo break por jornada: total sumado de la primera a la última marca
  // intermedia. Las marcas repetidas se indican, pero no cambian el total.
  function celdaBreak(b) {
    const titulo = b.motivo ? ` title="${esc(b.motivo)}"` : '';
    const rep = b.repetidas && b.repetidas.length
      ? `<div class="hr-sub">${plural(b.repetidas.length, 'marca repetida', 'marcas repetidas')}</div>` : '';
    if (b.estado === 'porOrden') {
      const exceso = b.excesoBreak ? `<div class="hr-sub hr-txt-warn">${minutosTexto(b.excesoBreak)} más de 1 h</div>` : '';
      return `<div${titulo}><strong>${minutosTexto(b.minutosBreak)}</strong><div class="hr-sub">${esc(b.salidaBreak)} – ${esc(b.retornoBreak)}</div>${exceso}${rep}</div>`;
    }
    if (b.estado === 'sinBreak') {
      return `<div${titulo}><strong>No tomó break</strong><div class="hr-sub">Salió ${esc(b.salidaJornada)}, antes de hora</div>${rep}</div>`;
    }
    if (b.estado === 'sinRetorno') {
      const estimado = b.retornoEstimado ? `<div class="hr-sub">Regreso estimado ${esc(b.retornoEstimado)} (1 h)</div>` : '';
      return `<div${titulo}><strong>Salida ${esc(b.salidaBreak)}</strong><div class="hr-sub hr-txt-warn">Sin registro de regreso</div>${estimado}${rep}</div>`;
    }
    if (b.estado === 'revisar' && b.salidaBreak && b.retornoBreak) {
      return `<div${titulo}><strong>${minutosTexto(b.minutosBreak)}</strong><div class="hr-sub">${esc(b.salidaBreak)} – ${esc(b.retornoBreak)}</div><div class="hr-sub hr-txt-warn">Por revisar</div></div>`;
    }
    return `<span${titulo}>${nota(b.estado === 'revisar' ? 'Por revisar' : 'Sin registro')}</span>`;
  }

  function requiereRevision(r) {
    const marcas = HorariosMarcaciones.analizar(r);
    return marcas.estado === 'revisar' || (marcas.cantidad === 1 && marcas.jornadaEstado === 'revisar') || compensacionDia(r).breakPorRevisar;
  }

  function renderDetalle(rows) {
    const tbody = $('hrTablaDetalle').querySelector('tbody');
    if (!rows.length) {
      $('hrPager').hidden = true;
      tbody.innerHTML = '<tr><td colspan="6" class="hr-empty"><i class="fa-regular fa-calendar-xmark"></i>No hay registros para este filtro.</td></tr>';
      return;
    }
    tbody.innerHTML = paginar(rows).map(filaDetalle).join('');
  }

  // ---------- paginacion ----------
  function paginar(lista) {
    const paginas = Math.max(1, Math.ceil(lista.length / state.porPagina));
    state.pagina = Math.min(Math.max(1, state.pagina), paginas);
    const inicio = (state.pagina - 1) * state.porPagina;
    renderPager(lista.length, paginas, inicio);
    return lista.slice(inicio, inicio + state.porPagina);
  }

  function renderPager(total, paginas, inicio) {
    $('hrPager').hidden = total === 0;
    const fin = Math.min(total, inicio + state.porPagina);
    $('hrPagerInfo').textContent = `Mostrando ${numero(inicio + 1)}–${numero(fin)} de ${numero(total)}`;

    const actual = state.pagina;
    const nums = new Set([1, paginas, actual - 1, actual, actual + 1].filter((n) => n >= 1 && n <= paginas));
    const orden = [...nums].sort((a, b) => a - b);
    let html = `<button type="button" class="hr-page" data-p="${actual - 1}" ${actual === 1 ? 'disabled' : ''} aria-label="Página anterior"><i class="fa-solid fa-chevron-left"></i></button>`;
    orden.forEach((n, i) => {
      if (i > 0 && n - orden[i - 1] > 1) html += '<span class="hr-page-gap">…</span>';
      html += `<button type="button" class="hr-page ${n === actual ? 'active' : ''}" data-p="${n}" ${n === actual ? 'aria-current="page"' : ''}>${n}</button>`;
    });
    html += `<button type="button" class="hr-page" data-p="${actual + 1}" ${actual === paginas ? 'disabled' : ''} aria-label="Página siguiente"><i class="fa-solid fa-chevron-right"></i></button>`;
    $('hrPagerPages').innerHTML = html;
  }

  // ---------- resumen por trabajador ----------
  function resumir(rows) {
    const map = new Map();
    rows.forEach((r) => {
      if (!map.has(r.DNI)) {
        map.set(r.DNI, {
          Trabajador: r.Trabajador, DNI: r.DNI, Cargo: r.Cargo,
          conMarca: 0, sinMarca: 0, diasTarde: 0, minTarde: 0, salidas: 0, minSalidas: 0,
          diasExtra: 0, minExtra: 0, papeletas: 0, horas: 0,
          debeTarde: 0, debeSalidas: 0, justificado: 0
        });
      }
      const s = map.get(r.DNI);
      if (esVacaciones(r)) s.vacaciones = (s.vacaciones || 0) + 1;
      else if (faltaJustificada(r)) s.faltasJustificadas = (s.faltasJustificadas || 0) + 1;
      else if (esSinMarca(r)) s.sinMarca += 1;
      else s.conMarca += 1;
      const tarde = esTarde(r) ? num(r.MinutosTarde) : 0;
      const antes = saleAntes(r) ? salidaAntesNeta(r) : 0;
      if (tarde) { s.diasTarde += 1; s.minTarde += tarde; }
      if (antes) { s.salidas += 1; s.minSalidas += antes; }
      // Con papeleta ese dia, la tardanza o la salida temprana estan justificadas: no se cobran.
      // La papeleta solo justifica el rango que autoriza; lo que queda fuera se cobra.
      const ev = evaluarDia(r);
      s.justificado += ev.justificado;
      s.debeTarde += ev.tarde;
      s.debeSalidas += ev.salida + ev.permiso;
      const comp = compensacionDia(r);
      if (comp.minutos) { s.debeCompensa = (s.debeCompensa || 0) + comp.minutos; s.diasCompensa = (s.diasCompensa || 0) + 1; }
      if (ev.tarde) s.diasDebeTarde = (s.diasDebeTarde || 0) + 1;
      if (ev.salida + ev.permiso) s.diasDebeSalida = (s.diasDebeSalida || 0) + 1;
      const extra = minutosExtra(r);
      if (extra) { s.diasExtra += 1; s.minExtra += extra; }
      const pagado = minutosPagadosAparte(r);
      if (pagado) { s.pagado = (s.pagado || 0) + pagado; s.diasPagado = (s.diasPagado || 0) + 1; }
      if (extraPorAprobar(r)) { s.extraPend = (s.extraPend || 0) + minutosExtraTolerado(r); s.diasExtraPend = (s.diasExtraPend || 0) + 1; }
      const usa = minutosUsaSaldo(r);
      if (usa) { s.usaSaldo = (s.usaSaldo || 0) + usa; s.diasUsaSaldo = (s.diasUsaSaldo || 0) + 1; }
      s.papeletas += num(r.CantidadPapeletas);
      s.horas += num(r.HorasPermiso);
    });
    const lista = [...map.values()];
    lista.forEach((s) => {
      s.asistencia = s.conMarca / Math.max(1, s.conMarca + s.sinMarca);
      // Saldo final: positivo = la empresa le debe; negativo = el trabajador debe.
      s.debeCompensa = s.debeCompensa || 0;
      s.usaSaldo = s.usaSaldo || 0;
      s.balance = s.minExtra - s.debeTarde - s.debeSalidas - s.debeCompensa - s.usaSaldo;
    });

    const { campo, dir } = state.orden;
    const signo = dir === 'asc' ? 1 : -1;
    lista.sort((a, b) => {
      if (campo === 'Trabajador') return signo * String(a.Trabajador).localeCompare(String(b.Trabajador), 'es');
      return signo * (a[campo] - b[campo]) || String(a.Trabajador).localeCompare(String(b.Trabajador), 'es');
    });
    return lista;
  }

  // Valor principal con su unidad + una linea de detalle debajo.
  function bloque(principal, detalle, tono = '') {
    return `<div class="hr-stat ${tono}"><div class="hr-stat__main">${principal}</div>${detalle ? `<div class="hr-sub">${detalle}</div>` : ''}</div>`;
  }

  function renderResumen(rows) {
    const tbody = $('hrTablaResumen').querySelector('tbody');
    const resumen = resumir(rows);
    document.querySelectorAll('#hrTablaResumen th.sortable').forEach((th) => {
      th.classList.toggle('sort-asc', th.dataset.orden === state.orden.campo && state.orden.dir === 'asc');
      th.classList.toggle('sort-desc', th.dataset.orden === state.orden.campo && state.orden.dir === 'desc');
    });
    if (!resumen.length) {
      $('hrPager').hidden = true;
      tbody.innerHTML = '<tr><td colspan="7" class="hr-empty"><i class="fa-regular fa-user"></i>No hay registros para este filtro.</td></tr>';
      return;
    }
    tbody.innerHTML = paginar(resumen).map((s) => {
      const b = bloquesResumen(s);
      return `
        <tr class="hr-row hr-clickable" data-dni="${esc(s.DNI)}" tabindex="0" title="Ver historial de ${esc(s.Trabajador)}">
          <td data-label="Trabajador">${celdaTrabajador(s.Trabajador, `${esc(s.DNI)} · ${esc(tipoTitulo(s.Cargo))}`)}</td>
          <td data-label="Asistencia">${b.asistencia}</td>
          <td data-label="Tardanzas">${b.tardanzas}</td>
          <td data-label="Salidas antes de hora">${b.salidas}</td>
          <td data-label="Saldo de horas">${b.balance}</td>
          <td data-label="Papeletas">${b.papeletas}</td>
          <td class="hr-col-action"><span class="hr-link">Ver detalle <i class="fa-solid fa-chevron-right"></i></span></td>
        </tr>`;
    }).join('');
  }

  function bloquesResumen(s) {
    const total = s.conMarca + s.sinMarca;
    const sinRegistros = bloque(nota('Sin registros'), '');
    return {
      asistencia: !total && s.vacaciones
        ? bloque(nota('De vacaciones'), plural(s.vacaciones, 'día', 'días'))
        : bloque(
          `${numero(s.conMarca)} de ${plural(total, 'día', 'días')}`,
          [s.sinMarca ? `${plural(s.sinMarca, 'día', 'días')} sin marcar` : 'Marcó todos los días',
            s.vacaciones ? `${plural(s.vacaciones, 'día', 'días')} de vacaciones` : '',
            s.faltasJustificadas ? `${plural(s.faltasJustificadas, 'falta justificada', 'faltas justificadas')}` : ''].filter(Boolean).join(' · '),
          s.sinMarca ? 'is-bad' : ''
        ),
      tardanzas: !s.conMarca ? sinRegistros : s.diasTarde
        ? bloque(plural(s.diasTarde, 'día tarde', 'días tarde'), `${minutosTexto(s.minTarde)} en total`, 'is-warn')
        : bloque(nota('Siempre puntual'), ''),
      salidas: !s.conMarca ? sinRegistros : s.salidas
        ? bloque(plural(s.salidas, 'vez', 'veces'), `${minutosTexto(s.minSalidas)} antes de hora`)
        : bloque(nota('Ninguna'), ''),
      extra: !s.conMarca ? sinRegistros : s.diasExtra
        ? bloque(`+${minutosTexto(s.minExtra)}`, `en ${plural(s.diasExtra, 'día', 'días')}`, 'is-ok')
        : bloque(nota('Sin tiempo extra'), ''),
      balance: !s.conMarca ? sinRegistros : (() => {
        const bt = balanceTexto(s.balance);
        return bloque(bt.texto, bt.detalle, bt.tono);
      })(),
      papeletas: s.papeletas
        ? bloque(plural(s.papeletas, 'papeleta', 'papeletas'), `${numero(s.horas, 2)} h de permiso`)
        : bloque(nota('Sin papeletas'), '')
    };
  }

  // ---------- saldo acumulado desde el corte ----------
  // El saldo se arrastra mes a mes desde esta fecha.
  const CORTE_SALDO = '2026-11-01';

  function diaAnterior(iso) {
    const [y, m, d] = String(iso).split('-').map(Number);
    return isoLocal(new Date(y, m - 1, d - 1));
  }

  // Divide un rango en meses (el servidor acepta hasta 62 dias por consulta).
  function mesesDelRango(desde, hasta) {
    const tramos = [];
    let inicio = desde;
    while (inicio <= hasta) {
      const [y, m] = inicio.split('-').map(Number);
      const finMes = isoLocal(new Date(y, m, 0));
      const fin = finMes < hasta ? finMes : hasta;
      tramos.push([inicio, fin]);
      inicio = isoLocal(new Date(y, m, 1)); // primer dia del mes siguiente
    }
    return tramos;
  }

  function saldoCorto(min) {
    if (min > 0) return `se le debe ${minutosTexto(min)}`;
    if (min < 0) return `debe ${minutosTexto(-min)}`;
    return 'sin saldo';
  }

  // Memoria de tramos ya consultados (todo el personal visible), compartida por
  // el saldo anterior de cada trabajador y la pestaña Saldos. Asi cada mes se
  // pide una sola vez al servidor y no una vez por trabajador.
  const tramosCache = new Map();

  function filasDelTramo(desde, hasta) {
    const clave = `${desde}|${hasta}`;
    if (!tramosCache.has(clave)) {
      const qs = new URLSearchParams({ desde, hasta });
      const p = fetch(`${API_CONFIG.baseURL}/horarios?${qs}`, { headers: getAuthHeaders(), cache: 'no-store' })
        .then(handleResponse)
        .then((data) => (Array.isArray(data?.data) ? data.data : []));
      p.catch(() => tramosCache.delete(clave)); // si falla, se reintenta la proxima vez
      tramosCache.set(clave, p);
    }
    return tramosCache.get(clave);
  }

  function limpiarTramos() { tramosCache.clear(); }

  // Precarga en segundo plano los meses anteriores al periodo en pantalla,
  // para que el saldo anterior aparezca al instante al abrir a alguien.
  function precargarSaldoAnterior() {
    const desde = $('hrDesde').value;
    if (!desde || desde <= CORTE_SALDO) return;
    mesesDelRango(CORTE_SALDO, diaAnterior(desde)).forEach(([a, b]) => { filasDelTramo(a, b).catch(() => {}); });
  }

  async function cargarSaldoAnterior(dni, desde) {
    const clave = `${dni}|${desde}`;
    if (state.saldos.has(clave)) return;
    const hasta = diaAnterior(desde);
    state.saldos.set(clave, { estado: 'cargando' });
    try {
      const tramos = mesesDelRango(CORTE_SALDO, hasta);
      const todos = await Promise.all(tramos.map(([a, b]) => filasDelTramo(a, b)));
      const meses = tramos.map(([a, b], i) => {
        const filas = todos[i].filter((r) => r.DNI === dni);
        return { desde: a, hasta: b, balance: filas.length ? resumir(filas)[0].balance : 0 };
      });
      state.saldos.set(clave, { estado: 'ok', meses, balance: meses.reduce((t, m) => t + m.balance, 0), hasta });
    } catch (error) {
      state.saldos.set(clave, { estado: 'error', mensaje: error?.message || 'No se pudo calcular' });
    }
    if (state.panel.dni === dni && $('hrDesde').value === desde) pintarCuenta();
  }

  function nombreMes(desde, hasta) {
    const [y, m, d] = desde.split('-').map(Number);
    const finMes = isoLocal(new Date(y, m, 0));
    const mes = new Date(y, m - 1, 1).toLocaleDateString('es-PE', { month: 'long', year: 'numeric' });
    const titulo = mes.charAt(0).toUpperCase() + mes.slice(1);
    // Mes incompleto: se indican los dias.
    return d === 1 && hasta === finMes ? titulo : `${titulo} (${fechaPartes(desde).corta.slice(0, 5)} – ${fechaPartes(hasta).corta.slice(0, 5)})`;
  }

  // ---------- pestaña Saldos: quien me debe horas y a quien le debo ----------
  // Saldo acumulado de todo el personal (que el usuario puede ver) desde el
  // corte hasta la fecha "Hasta". Se carga mes por mes.
  // Tras un cambio (ajuste, aprobacion, otro usuario) los saldos se recalculan
  // en segundo plano y la tabla anterior sigue visible hasta tener los nuevos.
  function refrescarSaldosTodos() {
    const st = state.saldosTodos;
    if (!st || st.estado !== 'ok') { state.saldosTodos = null; return; }
    st.viejo = true;
    if (state.vista === 'saldos') recalcularSaldosFondo();
  }

  async function recalcularSaldosFondo() {
    const st = state.saldosTodos;
    if (!st || !st.viejo || st.recalculando) return;
    st.recalculando = true;
    const hasta = st.hasta;
    try {
      const partes = await Promise.all(mesesDelRango(CORTE_SALDO, hasta).map(([a, b]) => filasDelTramo(a, b)));
      if (state.saldosTodos !== st) return;
      state.saldosTodos = { hasta, estado: 'ok', filas: [].concat(...partes) };
    } catch (e) {
      st.recalculando = false;
      return;
    }
    if (state.vista === 'saldos') render();
  }

  async function cargarSaldosTodos() {
    const hasta = $('hrHasta').value;
    if (!hasta || hasta < CORTE_SALDO) return;
    const actual = state.saldosTodos;
    if (actual && actual.hasta === hasta && actual.estado !== 'error') return;
    state.saldosTodos = { hasta, estado: 'cargando', filas: [] };
    if (state.vista === 'saldos') render();
    try {
      const partes = await Promise.all(mesesDelRango(CORTE_SALDO, hasta).map(([a, b]) => filasDelTramo(a, b)));
      const filas = [].concat(...partes);
      if (state.saldosTodos?.hasta !== hasta) return; // cambio la fecha mientras cargaba
      state.saldosTodos = { hasta, estado: 'ok', filas };
    } catch (error) {
      state.saldosTodos = { hasta, estado: 'error', mensaje: error?.message || 'No se pudo calcular' };
    }
    if (state.vista === 'saldos') render();
  }

  // "103 h 46 m": formato corto para columnas de horas
  function hm(min) {
    const t = Math.round(Math.abs(num(min)));
    return `${numero(Math.floor(t / 60))} h ${String(t % 60).padStart(2, '0')} m`;
  }

  // "COM DISTRIBUCION - 2020" -> "Distribución" (solo para mostrar)
  function areaCorta(area) {
    const base = String(area || '').replace(/\s*-\s*\d{4}\s*$/, '').replace(/^(COM|ADM)\s+/i, '').trim();
    const acentos = { DISTRIBUCION: 'Distribución', PRODUCCION: 'Producción', LOGISTICA: 'Logística', ALMACEN: 'Almacén' };
    return base.split(/\s+/).map((p, i) => acentos[p.toUpperCase()] ||
      ((i > 0 && CONECTORES.has(p.toLowerCase())) ? p.toLowerCase() : p.charAt(0).toUpperCase() + p.slice(1).toLowerCase())).join(' ');
  }

  // Tarjeta: cantidad de trabajadores; el total de horas queda como ayuda al pasar el mouse.
  function tarjetaSaldo(tipo, titulo, icono, minutos, personas, texto) {
    const activo = state.saldosFiltro === tipo ? ' active' : '';
    return `
      <button type="button" class="hr-scard hr-scard--${tipo}${activo}" data-saldo="${tipo}" aria-pressed="${activo ? 'true' : 'false'}"
        title="Total: ${hm(minutos).replace(/ m$/, ' min')}">
        <span class="hr-scard__top"><span>${titulo}</span><i class="${icono}" aria-hidden="true"></i></span>
        <strong class="hr-scard__num">${numero(personas)}</strong>
        <span class="hr-scard__personas">Trabajadores</span>
        <span class="hr-scard__txt">${texto}</span>
      </button>`;
  }

  function renderSaldos() {
    const tbody = $('hrTablaSaldos').querySelector('tbody');
    const hasta = $('hrHasta').value;
    $('hrSaldosCorte').value = hasta;
    $('hrSaldosPermisos').hidden = $('btnHrPermisos').hidden;
    $('hrSaldosDesde').value = CORTE_SALDO;
    const vacio = (html) => {
      $('hrPager').hidden = true;
      tbody.innerHTML = `<tr><td colspan="5" class="hr-empty">${html}</td></tr>`;
    };
    const st = state.saldosTodos;
    if (!hasta || hasta < CORTE_SALDO) {
      $('hrSaldosTot').innerHTML = '';
      vacio(`El saldo se cuenta desde el ${fechaPartes(CORTE_SALDO).corta}. Elige una fecha de corte posterior.`);
      return;
    }
    if (!st || st.hasta !== hasta || st.estado === 'cargando') {
      $('hrSaldosTot').innerHTML = '<div class="hr-scard hr-scard--cargando"></div><div class="hr-scard hr-scard--cargando"></div>';
      vacio(`<i class="fa-solid fa-spinner fa-spin"></i>Calculando el saldo de cada trabajador desde el ${fechaPartes(CORTE_SALDO).corta}…`);
      cargarSaldosTodos();
      return;
    }
    if (st.viejo) recalcularSaldosFondo();
    if (st.estado === 'error') {
      $('hrSaldosTot').innerHTML = '';
      vacio(esc(st.mensaje));
      return;
    }

    const texto = String($('hrSaldosBuscar').value || '').trim().toUpperCase();
    const area = $('hrSaldosArea').value;
    const filas = st.filas.filter((r) => (!texto || String(r.Trabajador || '').toUpperCase().includes(texto) || String(r.DNI || '').includes(texto)) &&
      (!area || r.AreaERP === area));
    const areaDe = new Map(filas.map((r) => [r.DNI, r.AreaERP]));
    const lista = resumir(filas).filter((s) => s.conMarca || s.balance);

    const favor = lista.filter((s) => s.balance > 0);
    const deben = lista.filter((s) => s.balance < 0);
    const suma = (l) => l.reduce((t, s) => t + Math.abs(s.balance), 0);
    const totFavor = suma(favor);
    const totDeben = suma(deben);
    $('hrSaldosTot').innerHTML =
      tarjetaSaldo('favor', 'Personal con saldo a favor', 'fa-solid fa-user-group', totFavor, favor.length,
        'Disponibilidad de horas para compensación, previa autorización.') +
      tarjetaSaldo('debe', 'Personal con saldo pendiente', 'fa-solid fa-user-group', totDeben, deben.length,
        'Requieren recuperación o regularización de horas.');
    // Menu Todos / A favor / Pendientes con su conteo
    const estado = $('hrSaldosEstado');
    estado.options[0].textContent = `Todos (${lista.length})`;
    estado.options[1].textContent = `A favor (${favor.length})`;
    estado.options[2].textContent = `Pendientes (${deben.length})`;
    estado.value = state.saldosFiltro;
    $('hrSaldosOrden').querySelector('span').textContent = state.saldosOrden === 'nombre' ? 'Por nombre' : 'Mayor saldo';

    let ver = state.saldosFiltro === 'debe' ? deben : state.saldosFiltro === 'favor' ? favor : lista;
    ver = [...ver].sort(state.saldosOrden === 'nombre'
      ? (a, b) => String(a.Trabajador).localeCompare(String(b.Trabajador), 'es')
      : (a, b) => Math.abs(b.balance) - Math.abs(a.balance) || String(a.Trabajador).localeCompare(String(b.Trabajador), 'es'));

    if (!ver.length) {
      vacio('<i class="fa-regular fa-user"></i>No hay trabajadores con este filtro.');
      return;
    }
    tbody.innerHTML = paginar(ver).map((s) => {
      const enContra = s.debeTarde + s.debeSalidas + s.debeCompensa + s.usaSaldo;
      const det = [];
      if (s.debeTarde) det.push(`Tardanzas ${minutosTexto(s.debeTarde)}`);
      if (s.debeSalidas) det.push(`Salidas antes ${minutosTexto(s.debeSalidas)}`);
      if (s.debeCompensa) det.push(`Compensación ${minutosTexto(s.debeCompensa)}`);
      if (s.usaSaldo) det.push(`Horas a favor usadas ${minutosTexto(s.usaSaldo)}`);
      const neto = s.balance > 0 ? `<span class="hr-neto is-ok">+${hm(s.balance)}</span>`
        : s.balance < 0 ? `<span class="hr-neto is-bad">−${hm(s.balance)}</span>`
          : '<span class="hr-neto">0 h 00 m</span>';
      return `
        <tr class="hr-row hr-clickable" data-dni="${esc(s.DNI)}" tabindex="0" title="Ver historial de ${esc(s.Trabajador)}">
          <td data-label="Trabajador"><div class="hr-name">${esc(tipoTitulo(s.Trabajador))}</div><div class="hr-sub">${esc(areaCorta(areaDe.get(s.DNI)))}</div></td>
          <td data-label="A favor" class="num" title="Tiempo extra en ${plural(s.diasExtra, 'día', 'días')}">${hm(s.minExtra)}</td>
          <td data-label="En contra" class="num" title="${esc(det.join(' · ') || 'Nada en contra')}">${hm(enContra)}</td>
          <td data-label="Saldo neto" class="num">${neto}</td>
          <td class="hr-col-action"><i class="fa-solid fa-chevron-right hr-chev" aria-hidden="true"></i></td>
        </tr>`;
    }).join('');
  }

  // Saldo anterior del trabajador abierto (null si el periodo empieza en el corte o antes).
  function saldoAnteriorPanel() {
    const desde = $('hrDesde').value;
    if (!desde || desde <= CORTE_SALDO) return null;
    return state.saldos.get(`${state.panel.dni}|${desde}`) || { estado: 'cargando' };
  }

  function pintarCuenta() {
    if (!state.panel.resumen) return;
    $('hrDrawerStats').innerHTML = consolidadoHtml(state.panel.resumen, saldoAnteriorPanel());
  }

  // Resumen del historial: a favor, debe, por aprobar y saldo si se aprueban las pendientes.
  function consolidadoHtml(s, anterior = null) {
    const enContra = s.debeTarde + s.debeSalidas + s.debeCompensa + s.usaSaldo;
    const total = s.conMarca + s.sinMarca;

    const detContra = [];
    if (s.usaSaldo) detContra.push(`Horas a favor usadas ${minutosTexto(s.usaSaldo)} (${plural(s.diasUsaSaldo || 0, 'día', 'días')})`);
    if (s.debeTarde) detContra.push(`Tardanzas ${minutosTexto(s.debeTarde)} (${plural(s.diasDebeTarde || 0, 'día', 'días')})`);
    if (s.debeSalidas) detContra.push(`Salidas antes ${minutosTexto(s.debeSalidas)} (${plural(s.diasDebeSalida || 0, 'día', 'días')})`);
    if (s.debeCompensa) detContra.push(`Papeletas de compensación ${minutosTexto(s.debeCompensa)} (${plural(s.diasCompensa || 0, 'día', 'días')})`);

    // Con saldo anterior (desde el corte), el total es el acumulado.
    const previo = anterior && anterior.estado === 'ok' ? anterior.balance : 0;
    const balance = s.balance + previo;
    const corte = fechaPartes(CORTE_SALDO).corta;
    const alDia = fechaPartes($('hrHasta').value).corta;
    let saldoTitulo; let saldoValor; let saldoTexto; let tono;
    if (balance > 0) {
      tono = 'ok'; saldoTitulo = 'Se le debe'; saldoValor = minutosTexto(balance);
      saldoTexto = 'Trabajó más de lo que debe. La empresa le debe este tiempo.';
    } else if (balance < 0) {
      tono = 'bad'; saldoTitulo = 'Le falta'; saldoValor = minutosTexto(-balance);
      saldoTexto = 'Sus tardanzas o salidas superan su tiempo extra. Debe este tiempo.';
    } else {
      tono = 'neutral'; saldoTitulo = 'Saldo'; saldoValor = '0 min';
      saldoTexto = 'Lo que debía quedó cubierto con su tiempo extra.';
    }
    let cajaAnterior = '';
    if (anterior) {
      if (anterior.estado === 'ok') {
        saldoTitulo += ' en total';
        saldoTexto = `Del ${corte} al ${alDia}`;
        const meses = `Total del ${corte} al ${fechaPartes(anterior.hasta).corta}`;
        cajaAnterior = `
        <span class="hr-cuenta__op" aria-hidden="true">+</span>
        <div class="hr-cuenta__box">
          <span class="hr-cuenta__label">Saldo anterior${previo < 0 ? ' · debe' : previo > 0 ? ' · se le debe' : ''}</span>
          <strong class="hr-cuenta__num ${previo < 0 ? 'is-bad' : previo > 0 ? 'is-ok' : ''}">${minutosTexto(Math.abs(previo))}</strong>
          <span class="hr-cuenta__det">${esc(meses)}</span>
        </div>`;
      } else {
        const msg = anterior.estado === 'error'
          ? `<span class="hr-txt-warn">No disponible: ${esc(anterior.mensaje)}</span>`
          : `<i class="fa-solid fa-spinner fa-spin"></i> Calculando desde el ${corte}…`;
        saldoTexto = anterior.estado === 'error' ? 'Solo de este periodo: no se pudo sumar el saldo anterior.' : 'Solo de este periodo. Falta sumar el saldo anterior…';
        cajaAnterior = `
        <span class="hr-cuenta__op" aria-hidden="true">+</span>
        <div class="hr-cuenta__box">
          <span class="hr-cuenta__label">Saldo anterior</span>
          <span class="hr-cuenta__det">${msg}</span>
        </div>`;
      }
    }

    return `
      <div class="hr-cuenta${anterior ? ' hr-cuenta--4' : ''}">
        <div class="hr-cuenta__box">
          <span class="hr-cuenta__label">Tiempo a favor</span>
          <strong class="hr-cuenta__num is-ok">${minutosTexto(s.minExtra)}</strong>
          <span class="hr-cuenta__det">${s.diasExtra ? `Se quedó después de hora ${plural(s.diasExtra, 'día', 'días')}` : 'No tuvo tiempo extra'}</span>
          ${s.pagado ? `<span class="hr-cuenta__det hr-txt-pago">Pagadas aparte: ${minutosTexto(s.pagado)} (${plural(s.diasPagado, 'día', 'días')})</span>` : ''}
          ${s.extraPend ? `<button type="button" class="hr-cuenta__pend" data-ver-pendientes title="Ver los días por aprobar">Por aprobar: ${minutosTexto(s.extraPend)} (${plural(s.diasExtraPend, 'día', 'días')}) · <u>Revisar</u></button>` : ''}
        </div>
        <span class="hr-cuenta__op" aria-hidden="true">−</span>
        <div class="hr-cuenta__box">
          <span class="hr-cuenta__label">Tiempo en contra</span>
          <strong class="hr-cuenta__num ${enContra ? 'is-bad' : ''}">${minutosTexto(enContra)}</strong>
          <span class="hr-cuenta__det">${detContra.length ? detContra.join(' · ') : 'Sin tardanzas ni salidas antes'}</span>
        </div>
        ${cajaAnterior}
        <span class="hr-cuenta__op" aria-hidden="true">=</span>
        <div class="hr-cuenta__box hr-cuenta__box--saldo is-${tono}">
          <span class="hr-cuenta__label">${saldoTitulo}</span>
          <strong class="hr-cuenta__num">${saldoValor}</strong>
          <span class="hr-cuenta__det">${saldoTexto}</span>
        </div>
      </div>`;
  }

  // ---------- historial de un trabajador (panel lateral) ----------
  function detalleDia(r) {
    const ev = evaluarDia(r);
    const comp = compensacionDia(r);
    const extra = minutosExtra(r);
    const impactos = [
      [extra, 'Tiempo extra', '+'],
      [comp.minutos, 'Por compensar' + (comp.breakPorRevisar ? ' (provisional)' : ''), ''],
      [ev.tarde, 'Tardanza por descontar', ''],
      [ev.salida, 'Salida anticipada por descontar', ''],
      [ev.permiso, 'Tiempo fuera del permiso', ''],
      [minutosUsaSaldo(r), 'Horas a favor usadas', '']
    ];
    const resumen = impactos.filter(([min]) => min > 0)
      .map(([min, etiqueta, signo]) =>
        '<div><dt>' + etiqueta + '</dt><dd>' + signo + minutosTexto(min) + '</dd></div>').join('');
    const avisos = [];
    if (esVacaciones(r)) {
      avisos.push('De vacaciones' + (num(r.CantidadMarcas) ? ' · Registró ' + plural(num(r.CantidadMarcas), 'marca', 'marcas') : ''));
    } else if (faltaJustificada(r)) avisos.push('Falta justificada');
    else if (esSinMarca(r)) avisos.push('Sin marcaciones');
    if (comp.breakPorRevisar) {
      const b = HorariosMarcaciones.analizar(r);
      // El detalle del break ya se explica en "Marcas del día".
      avisos.push(b.estado === 'sinRetorno'
        ? 'Descuento del break pendiente: falta el regreso.'
        : 'Break por revisar. El descuento está pendiente.');
    }
    const notas = ev.notas.map((n) => ({ ...n }));
    if (comp.breakNoUsado) notas.push({ ok: true, txt: minutosTexto(comp.breakNoUsado) + ' de break sin uso registrado se restaron de la compensación.' });
    tramosPapeleta(r).filter((t) => !esCompensacion(t.tipo)).forEach((t) => {
      const fin = t.r !== null ? hhmm(t.r) : 'fin de turno';
      notas.push({ok: true, txt: (t.tipo || 'Permiso') + ' de ' + hhmm(t.s) + ' a ' + fin + ' · Sin descuento'});
    });
    const lista = notas.length ? '<ul class="hr-notas">' + notas.map((n) =>
      '<li class="' + (n.ok ? 'is-ok' : 'is-warn') + '">' + esc(n.txt) + '</li>').join('') + '</ul>' : '';
    const impacto = (resumen ? '<dl class="hr-impacto">' + resumen + '</dl>' : '') +
      (avisos.length ? '<p class="hr-impacto__aviso">' + avisos.map(esc).join(' · ') + '</p>' : '') +
      (!resumen && !avisos.length ? '<p class="hr-impacto__aviso">Sin horas a favor ni en contra este día</p>' : '') +
      (!tienePapeleta(r) ? lista : '') + bloqueAjuste(r);
    const avisosPanel = avisos.filter((t) => t !== 'Falta justificada');
    const avisosHtml = avisosPanel.length ? '<p class="hr-impacto__aviso">' + avisosPanel.map(esc).join(' · ') + '</p>' : '';
    return { impacto, avisos: avisosHtml, lista: !tienePapeleta(r) ? lista : '', papeleta: tienePapeleta(r) ? tarjetaPapeleta(r, lista) : '' };
  }

  // Papeleta del dia en un solo bloque: numero, tipo, horario, motivo,
  // como se cumplio y el enlace a su PDF.
  function tarjetaPapeleta(r, lista) {
    const numeros = String(r.NumeroPapeleta || '').split('/').map((n) => n.trim()).filter(Boolean);
    const pdfs = numeros.map((n) =>
      '<button type="button" class="hr-btn hr-btn--sm" data-pdf="' + esc(r.DNI) + '|' + esc(r.Fecha) + '|' + esc(n) + '" title="Ver el PDF de la papeleta N° ' + esc(n) + '">' +
      '<i class="fa-regular fa-file-pdf" aria-hidden="true"></i> ' + (numeros.length > 1 ? 'PDF N° ' + esc(n) : 'Ver PDF') + '</button>').join('');
    const titulo = (numeros.length > 1 ? 'Papeletas N° ' : 'Papeleta N° ') + esc(numeros.join(' / ') || '—');
    const detalle = [tipoOracion(r.TipoPermiso || 'Permiso'), r.HorarioPermiso].filter(Boolean).map(esc).join(' · ');
    return '<section class="hr-pap">' +
      '<header class="hr-pap__head">' +
        '<i class="fa-regular fa-file-lines" aria-hidden="true"></i>' +
        '<div class="hr-pap__titulo"><strong>' + titulo + '</strong><span>' + detalle + '</span></div>' +
        '<div class="hr-pap__acciones">' + pdfs + '</div>' +
      '</header>' +
      (r.MotivoPermiso ? '<p class="hr-pap__motivo">' + esc(tipoOracion(r.MotivoPermiso)) + '</p>' : '') +
      lista +
    '</section>';
  }

  // ---------- PDF de la papeleta ----------
  function cerrarPdf() {
    const overlay = document.getElementById('hrPdfOverlay');
    if (!overlay) return;
    const frame = overlay.querySelector('iframe');
    if (frame && frame.dataset.url) URL.revokeObjectURL(frame.dataset.url);
    overlay.remove();
  }

  async function verPdfPapeleta(dni, fecha, numero, boton) {
    if (boton) boton.disabled = true;
    try {
      const qs = new URLSearchParams({ dni, fecha });
      const resp = await fetch(`${API_CONFIG.baseURL}/horarios/papeletas-dia?${qs}`, { headers: getAuthHeaders(), cache: 'no-store' });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(json.message || 'No se pudo buscar la papeleta');
      const pap = (json.data || []).find((x) => String(x.NumeroPP).trim() === String(numero).trim());
      if (!pap) throw new Error(`No se encontró la papeleta N° ${numero}.`);

      const pdf = await fetch(`${API_CONFIG.baseURL}/papeletas/${Number(pap.IdPP)}/pdf`, { headers: getAuthHeaders() });
      if (!pdf.ok) {
        const err = await pdf.json().catch(() => ({}));
        throw new Error(err.message || `No se pudo abrir el PDF de la papeleta N° ${numero}.`);
      }
      const url = URL.createObjectURL(await pdf.blob());
      cerrarPdf();
      const overlay = document.createElement('div');
      overlay.id = 'hrPdfOverlay';
      overlay.innerHTML = `
        <div style="position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:10000"></div>
        <div role="dialog" aria-label="Papeleta N° ${esc(numero)}" style="position:fixed;inset:2.5vh 2.5vw;background:#fff;border-radius:10px;overflow:hidden;z-index:10001;display:flex;flex-direction:column;box-shadow:0 18px 45px rgba(0,0,0,.35)">
          <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid #e5e7eb;background:#f8fafc">
            <strong>Papeleta N° ${esc(numero)}</strong>
            <button type="button" class="hr-btn hr-btn--sm" data-cerrar-pdf>Cerrar</button>
          </div>
          <iframe title="Papeleta N° ${esc(numero)}" style="flex:1;border:0;width:100%"></iframe>
        </div>`;
      document.body.appendChild(overlay);
      const frame = overlay.querySelector('iframe');
      frame.dataset.url = url;
      frame.src = url;
      overlay.querySelectorAll('[data-cerrar-pdf]').forEach((el) => el.addEventListener('click', cerrarPdf));
    } catch (error) {
      alert(error.message || 'No se pudo abrir el PDF de la papeleta.');
    } finally {
      if (boton) boton.disabled = false;
    }
  }

  // ---------- reporte Excel ----------
  const EXCELJS_URL = 'https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js';

  function cargarExcelJS() {
    if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = EXCELJS_URL;
      s.onload = () => (window.ExcelJS ? resolve(window.ExcelJS) : reject(new Error('No se pudo cargar ExcelJS')));
      s.onerror = () => reject(new Error('No se pudo cargar la librería de Excel. Revisa tu conexión.'));
      document.head.appendChild(s);
    });
  }

  function estadoTexto(r) {
    if (esVacaciones(r)) return 'Vacaciones';
    if (faltaJustificada(r)) return 'Falta justificada';
    if (esSinMarca(r)) return 'Falta';
    if (num(r.CantidadMarcas) < 2) {
      const j = HorariosMarcaciones.analizar(r);
      if (j.jornadaEstado === 'salidaProbable') return 'No marcó entrada';
      if (j.jornadaEstado === 'entradaProbable') return enTurno(r) ? 'En turno' : 'No marcó salida';
      return 'Marca por revisar';
    }
    if (saleAntes(r)) return 'Salió antes';
    return 'Asistió';
  }

  function saldoTexto(min) {
    if (min > 0) return `Se le debe ${minutosTexto(min)}`;
    if (min < 0) return `Le falta ${minutosTexto(-min)}`;
    return 'Sin saldo';
  }

  function estilarHoja(ws) {
    const head = ws.getRow(1);
    head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
    head.alignment = { vertical: 'middle', wrapText: true };
    head.height = 32;
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
  }

  async function exportarExcel(soloFilas) {
    const rows = Array.isArray(soloFilas) ? soloFilas : filasFiltradas();
    if (!rows.length) { Swal.fire({ icon: 'info', title: 'Sin datos', text: 'No hay datos para exportar con los filtros actuales.', confirmButtonText: 'Entendido', allowOutsideClick: false }); return; }
    const btn = $('btnHrExportar');
    btn.disabled = true;
    try {
      const ExcelJS = await cargarExcelJS();
      const wb = new ExcelJS.Workbook();
      wb.creator = 'Sistema de Papeletas GP';
      wb.created = new Date();
      const desde = fechaPartes($('hrDesde').value).corta;
      const hasta = fechaPartes($('hrHasta').value).corta;

      // Hoja 1: resumen por trabajador
      const areaDe = new Map(rows.map((r) => [r.DNI, r.AreaERP || '']));
      const lista = resumir(rows).sort((a, b) => String(a.Trabajador).localeCompare(String(b.Trabajador), 'es'));
      const ws1 = wb.addWorksheet('Resumen');
      ws1.columns = [
        { header: 'Trabajador', key: 'trab', width: 36 },
        { header: 'DNI', key: 'dni', width: 11 },
        { header: 'Cargo', key: 'cargo', width: 30 },
        { header: 'Área', key: 'area', width: 32 },
        { header: 'Días trabajados', key: 'dias', width: 11 },
        { header: 'Días sin marcar', key: 'sin', width: 11 },
        { header: 'Faltas justificadas', key: 'fj', width: 12 },
        { header: 'Días de vacaciones', key: 'vac', width: 12 },
        { header: 'Días con tardanza', key: 'dt', width: 11 },
        { header: 'Tardanza a descontar (min)', key: 'mt', width: 14 },
        { header: 'Días con salida antes', key: 'ds', width: 11 },
        { header: 'Salida antes a descontar (min)', key: 'ms', width: 14 },
        { header: 'Extra que suma al saldo (min)', key: 'ex', width: 14 },
        { header: 'Extra por aprobar (min)', key: 'exp', width: 13 },
        { header: 'Extra pagado aparte, no suma (min)', key: 'pag', width: 15 },
        { header: 'Compensación a reponer (min)', key: 'co', width: 14 },
        { header: 'Horas a favor usadas (min)', key: 'us', width: 14 },
        { header: 'Justificado con papeleta (min)', key: 'ju', width: 14 },
        { header: 'Saldo (min)', key: 'saldo', width: 11 },
        { header: 'Saldo', key: 'saldoTxt', width: 24 },
        { header: 'Papeletas', key: 'pap', width: 10 },
        { header: 'Horas de permiso', key: 'hp', width: 11 }
      ];
      lista.forEach((s) => {
        const row = ws1.addRow({
          trab: s.Trabajador, dni: s.DNI, cargo: tipoTitulo(s.Cargo), area: areaDe.get(s.DNI),
          dias: s.conMarca, sin: s.sinMarca, fj: s.faltasJustificadas || 0, vac: s.vacaciones || 0,
          dt: s.diasTarde, mt: s.debeTarde, ds: s.salidas, ms: s.debeSalidas,
          ex: s.minExtra, exp: s.extraPend || 0, pag: s.pagado || 0, co: s.debeCompensa, us: s.usaSaldo, ju: s.justificado, saldo: s.balance, saldoTxt: saldoTexto(s.balance),
          pap: s.papeletas, hp: Number(s.horas.toFixed(2))
        });
        const c = row.getCell('saldoTxt');
        c.font = { bold: true, color: { argb: s.balance > 0 ? 'FF15803D' : s.balance < 0 ? 'FFDC2626' : 'FF334155' } };
      });
      estilarHoja(ws1);

      // Hoja 2: detalle por dia
      const ws2 = wb.addWorksheet('Detalle');
      ws2.columns = [
        { header: 'Fecha', key: 'fecha', width: 11 },
        { header: 'Día', key: 'dia', width: 10 },
        { header: 'Trabajador', key: 'trab', width: 36 },
        { header: 'DNI', key: 'dni', width: 11 },
        { header: 'Cargo', key: 'cargo', width: 28 },
        { header: 'Área', key: 'area', width: 30 },
        { header: 'Horario', key: 'horario', width: 14 },
        { header: 'Entrada', key: 'ent', width: 9 },
        { header: 'Salida a break', key: 'breakSalida', width: 15 },
        { header: 'Retorno de break', key: 'breakRetorno', width: 17 },
        { header: 'Break (min)', key: 'breakMinutos', width: 12 },
        { header: 'Identificación de break', key: 'breakEstado', width: 65 },
        { header: 'Control de jornada', key: 'jornadaControl', width: 65 },
        { header: 'Salida', key: 'sal', width: 9 },
        { header: 'Marcas del día', key: 'marcas', width: 30 },
        { header: 'Estado', key: 'estado', width: 16 },
        { header: 'Tardanza (min)', key: 'mt', width: 10 },
        { header: 'Salida antes (min)', key: 'ms', width: 10 },
        { header: 'Extra que suma al saldo (min)', key: 'ex', width: 12 },
        { header: 'Extra por aprobar (min)', key: 'exp', width: 11 },
        { header: 'Extra aprobado por', key: 'exPor', width: 22 },
        { header: 'Fecha de aprobación', key: 'exFecha', width: 18 },
        { header: 'Extra pagado aparte, no suma (min)', key: 'pag', width: 15 },
        { header: 'Pagado aparte (rango)', key: 'pagRango', width: 15 },
        { header: 'A descontar (min)', key: 'desc', width: 11 },
        { header: 'Papeleta N°', key: 'np', width: 12 },
        { header: 'Tipo de permiso', key: 'tp', width: 18 },
        { header: 'Horario del permiso', key: 'hp', width: 24 },
        { header: 'Motivo', key: 'motivo', width: 34 },
        { header: 'Horas de permiso', key: 'horas', width: 10 },
        { header: 'Control de papeleta', key: 'control', width: 46 },
        { header: 'Ajuste manual', key: 'ajuste', width: 40 },
        { header: 'Observación', key: 'obs', width: 40 }
      ];
      rows.forEach((r) => {
        const f = fechaPartes(r.Fecha);
        const ev = evaluarDia(r);
        const marcas = [r.Marca1, r.Marca2, r.Marca3, r.Marca4, r.Marca5, r.Marca6, r.Marca7, r.Marca8].map(hora).filter(Boolean);
        const a = r.Ajuste;
        const b = HorariosMarcaciones.analizar(r);
        ws2.addRow({
          fecha: f.corta, dia: f.dia, trab: r.Trabajador, dni: r.DNI, cargo: tipoTitulo(r.Cargo), area: r.AreaERP || '',
          horario: hora(r.HoraEntradaProgramada) ? `${hora(r.HoraEntradaProgramada)} - ${hora(r.HoraSalidaProgramada)}` : '',
          ent: esSinMarca(r) ? '' : b.entradaJornada,
          breakSalida: b.salidaBreak,
          breakRetorno: b.retornoBreak,
          breakMinutos: b.minutosBreak,
          breakEstado: b.motivo,
          jornadaControl: b.jornadaMotivo,
          sal: b.salidaJornada,
          marcas: marcas.join(', '),
          estado: estadoTexto(r),
          mt: esTarde(r) ? num(r.MinutosTarde) : 0,
          ms: saleAntes(r) ? salidaAntesNeta(r) : 0,
          ex: minutosExtra(r),
          exp: extraPorAprobar(r) ? minutosExtraTolerado(r) : 0,
          pag: minutosPagadosAparte(r),
          pagRango: a && a.PagoExtraDesde ? `${a.PagoExtraDesde} - ${a.PagoExtraHasta}` : '',
          exPor: a && a.ExtraAprobado ? (a.ExtraAprobadoNombre || a.ExtraAprobadoPor || '') : '',
          exFecha: a && a.ExtraAprobado && a.ExtraAprobadoFecha ? aprobadoPorTexto({ ExtraAprobado: true, ExtraAprobadoFecha: a.ExtraAprobadoFecha }) : '',
          desc: ev.tarde + ev.salida + ev.permiso + compensacionDia(r).minutos + minutosUsaSaldo(r),
          np: tienePapeleta(r) ? r.NumeroPapeleta : '',
          tp: tienePapeleta(r) ? r.TipoPermiso : '',
          hp: tienePapeleta(r) ? r.HorarioPermiso : '',
          motivo: tienePapeleta(r) ? tipoOracion(r.MotivoPermiso) : '',
          horas: tienePapeleta(r) ? num(r.HorasPermiso) : '',
          control: ev.notas.map((n) => `${n.ok ? 'OK' : 'REVISAR'}: ${n.txt}`).join(' | '),
          ajuste: a ? `${a.Usuario}: ${a.Motivo}` : '',
          obs: a && a.Observacion ? a.Observacion : ''
        });
      });
      estilarHoja(ws2);

      const buffer = await wb.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `Horarios_${desde.replace(/\//g, '-')}_al_${hasta.replace(/\//g, '-')}.xlsx`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (error) {
      Swal.fire({ icon: 'error', title: 'No se pudo generar el Excel', text: error?.message || '', confirmButtonText: 'Entendido', allowOutsideClick: false });
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- permisos de ajuste (solo ADMIN / RRHH) ----------
  async function cargarPermisos() {
    const tbody = $('hrPermTabla');
    try {
      const response = await fetch(`${API_CONFIG.baseURL}/horarios/permisos-ajuste`, { headers: getAuthHeaders(), cache: 'no-store' });
      const data = await handleResponse(response);
      const lista = Array.isArray(data?.data) ? data.data : [];
      tbody.innerHTML = lista.length ? lista.map((u) => {
        const quien = u.TienePermiso && (u.UsuarioModifica || u.AsignadoPor)
          ? `<div class="hr-sub">Dado por ${esc(u.UsuarioModifica || u.AsignadoPor)}</div>` : '';
        return `
          <tr>
            <td>
              <div class="hr-name">${esc(u.Nombre || u.UserLogon)}</div>
              <div class="hr-sub">${esc(u.UserLogon)}</div>
            </td>
            <td>${u.Areas ? `<span class="hr-sub">${esc(u.Areas)}</span>` : nota('Sin áreas asignadas')}</td>
            <td class="center">
              <label class="hr-switch" title="${u.TienePermiso ? 'Quitar permiso' : 'Dar permiso'}">
                <input type="checkbox" data-logon="${esc(u.UserLogon)}" ${u.TienePermiso ? 'checked' : ''} ${u.Areas ? '' : 'disabled'}>
                <span></span>
              </label>
              ${quien}
            </td>
          </tr>`;
      }).join('') : '<tr><td colspan="3" class="hr-empty">No hay jefes (nivel 2) registrados.</td></tr>';
    } catch (error) {
      tbody.innerHTML = `<tr><td colspan="3" class="hr-empty">${esc(error?.message || 'No se pudo cargar la lista')}</td></tr>`;
    }
  }

  function abrirPermisos() {
    $('hrPermError').hidden = true;
    $('hrPermTabla').innerHTML = '<tr><td colspan="3" class="hr-empty"><i class="fa-solid fa-spinner fa-spin"></i>Cargando…</td></tr>';
    $('hrPermModal').hidden = false;
    $('hrPermOverlay').hidden = false;
    cargarPermisos();
  }

  function cerrarPermisos() {
    $('hrPermModal').hidden = true;
    $('hrPermOverlay').hidden = true;
  }

  // ---------- ajustes manuales ----------
  // Ajuste del dia en el historial: tipo, motivo, impacto y quien lo registro
  function bloqueAjuste(r) {
    const a = r.Ajuste;
    if (!a) return '';
    const tipos = [];
    if (a.NoContarFalta) tipos.push('Justificación de inasistencia');
    if (a.NoContarTardanza) tipos.push('Tardanza justificada');
    if (a.NoContarSalida) tipos.push('Salida anticipada justificada');
    if (a.NoContarExtra) tipos.push('Tiempo extra no considerado');
    if (a.MarcaEntrada || a.MarcaSalida) tipos.push('Marca registrada (' + [a.MarcaEntrada ? `entrada ${a.MarcaEntrada}` : '', a.MarcaSalida ? `salida ${a.MarcaSalida}` : ''].filter(Boolean).join(' y ') + ')');
    if (a.HoraEntrada || a.HoraSalida) tipos.push(`Cambio de horario (${a.HoraEntrada || '—'} – ${a.HoraSalida || '—'})`);
    if (a.UsaSaldoDesde && a.UsaSaldoHasta) tipos.push(`Compensación con horas a favor (${a.UsaSaldoDesde} – ${a.UsaSaldoHasta})`);
    if (a.PagoExtraDesde && a.PagoExtraHasta) tipos.push(`Pago de horas extra (${a.PagoExtraDesde} – ${a.PagoExtraHasta})`);
    if (a.ExtraAprobado) tipos.push('Horas extra aprobadas');
    if (!tipos.length) tipos.push('Ajuste manual');
    // Impacto: saldo del dia sin el ajuste vs con el ajuste
    const antes = metricasDia(filaBase(r));
    const despues = metricasDia(r);
    const diff = despues.saldo - antes.saldo;
    let impacto = ['Sin cambio en el saldo', ''];
    if (a.NoContarFalta || (diff === 0 && (a.NoContarTardanza || a.NoContarSalida))) impacto = ['Sin penalización horaria', 'is-ok'];
    else if (diff > 0) impacto = [`Suma ${minutosTexto(diff)} a su saldo`, 'is-ok'];
    else if (diff < 0) impacto = [`Descuenta ${minutosTexto(-diff)} de su saldo`, 'is-bad'];
    const boton = state.puedeAjustar
      ? `<button type="button" class="hr-btn hr-btn--sm" data-ajustar="${esc(r.DNI)}|${esc(r.Fecha)}"><i class="fa-solid fa-pen" aria-hidden="true"></i> Editar ajuste</button>`
      : '';
    return `<div class="hr-ajreg">
        <div class="hr-ajreg__head"><span><i class="fa-regular fa-file-lines" aria-hidden="true"></i> Ajuste de asistencia</span>${boton}</div>
        <div class="hr-ajreg__grid">
          <div><small>Tipo de ajuste</small><b>${esc(tipos.join(' · '))}</b></div>
          <div><small>Motivo</small><b>${esc(a.Motivo || '—')}</b></div>
          <div><small>Impacto en el balance</small><b class="${impacto[1]}">${esc(impacto[0])}</b></div>
          <div><small>Registrado por</small><b><i class="fa-regular fa-user" aria-hidden="true"></i> ${esc(a.Usuario || '—')}</b></div>
          ${a.Observacion ? `<div class="hr-ajreg__full"><small>Observación</small><b>${esc(a.Observacion)}</b></div>` : ''}
        </div>
      </div>`;
  }

  function notaAjuste(a) {
    const que = [];
    if (a.NoContarFalta) que.push('falta');
    if (a.NoContarTardanza) que.push('tardanza');
    if (a.NoContarSalida) que.push('salida antes');
    if (a.NoContarExtra) que.push('tiempo extra');
    const partes = [];
    if (que.length) partes.push(`no cuenta: ${que.join(', ')}`);
    if (a.MarcaEntrada || a.MarcaSalida) {
      partes.push(`marca registrada: ${[a.MarcaEntrada ? `entrada ${a.MarcaEntrada}` : '', a.MarcaSalida ? `salida ${a.MarcaSalida}` : ''].filter(Boolean).join(' y ')}`);
    }
    if (a.HoraEntrada || a.HoraSalida) partes.push(`horario corregido ${a.HoraEntrada || '—'} – ${a.HoraSalida || '—'} (era ${a.HorarioOriginal.replace('-', ' – ')})`);
    if (a.ExtraAprobado) partes.push(`horas extra aprobadas${aprobadoPorTexto(a) ? ` por ${aprobadoPorTexto(a)}` : ''}`);
    if (a.PagoExtraDesde && a.PagoExtraHasta) {
      partes.push(`horas extra pagadas aparte de ${a.PagoExtraDesde} a ${a.PagoExtraHasta}`);
    }
    if (a.UsaSaldoDesde && a.UsaSaldoHasta) {
      const min = aMinutos(a.UsaSaldoHasta) - aMinutos(a.UsaSaldoDesde);
      partes.push(`usó horas a favor de ${a.UsaSaldoDesde} a ${a.UsaSaldoHasta} (${minutosTexto(min)})`);
    }
    return `<span class="hr-ajuste" title="${esc(a.Motivo)}"><i class="fa-solid fa-pen"></i> Ajustado por ${esc(a.Usuario)}: ${esc(partes.join(' · '))}<br><em>${esc(a.Motivo)}</em>${a.Observacion ? `<br><span class="hr-ajuste__obs"><i class="fa-regular fa-note-sticky" aria-hidden="true"></i> ${esc(a.Observacion)}</span>` : ''}</span>`;
  }

  let ajusteEnEdicion = null;

  // El dia tal como vino de SIGA, sin el ajuste que pudiera tener guardado.
  function filaBase(r) {
    const a = r.Ajuste;
    if (!a) return { ...r };
    const [e, s] = String(a.HorarioOriginal || '').split('-');
    return {
      ...r, Ajuste: null,
      HoraEntradaProgramada: e || r.HoraEntradaProgramada,
      HoraSalidaProgramada: s || r.HoraSalidaProgramada,
      MinutosTarde: a.MinutosTardeOriginal ?? r.MinutosTarde,
      MinutosSalidaAntes: a.MinutosSalidaAntesOriginal ?? r.MinutosSalidaAntes,
      ...(a.MarcasOriginal || {})
    };
  }

  // Marca olvidada: mismas reglas que el servidor (aplicarMarcas en horarios.routes.js).
  function aplicarMarcasFila(d, entrada, salida) {
    let marcas = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => aMinutos(d['Marca' + i])).filter((m) => m !== null);
    const e = aMinutos(entrada);
    const sa = aMinutos(salida);
    if (e !== null) marcas = [e, ...marcas.filter((m) => m > e)];
    if (sa !== null) marcas = [...marcas.filter((m) => m < sa), sa];
    marcas = [...new Set(marcas)].sort((a, b) => a - b).slice(0, 8);
    for (let i = 1; i <= 8; i += 1) d['Marca' + i] = marcas[i - 1] !== undefined ? hhmm(marcas[i - 1]) : null;
    d.CantidadMarcas = marcas.length;
    d.PrimeraMarca = marcas.length ? hhmm(marcas[0]) : null;
    d.UltimaMarca = marcas.length > 1 ? hhmm(marcas[marcas.length - 1]) : null;
    if (marcas.length) d.SinMarcas = 'NO';
  }

  // Aplica en el navegador las mismas reglas que el servidor al guardar un ajuste.
  function simularAjuste(r, op) {
    const base = filaBase(r);
    if (!(op.falta || op.tardanza || op.salida || op.extra || op.entrada || op.salidaHora || (op.usaDesde && op.usaHasta) ||
      op.marcaEntrada || op.marcaSalida || (op.pagoDesde && op.pagoHasta))) return base;
    const d = { ...base, Ajuste: {
      NoContarFalta: !!op.falta, NoContarTardanza: !!op.tardanza, NoContarSalida: !!op.salida, NoContarExtra: !!op.extra,
      HoraEntrada: op.entrada || null, HoraSalida: op.salidaHora || null,
      UsaSaldoDesde: op.usaDesde || null, UsaSaldoHasta: op.usaHasta || null,
      MarcaEntrada: op.marcaEntrada || null, MarcaSalida: op.marcaSalida || null,
      ExtraAprobado: !!(r.Ajuste && r.Ajuste.ExtraAprobado),
      PagoExtraDesde: op.pagoDesde || null, PagoExtraHasta: op.pagoHasta || null,
      HorarioOriginal: `${hora(base.HoraEntradaProgramada)}-${hora(base.HoraSalidaProgramada)}`
    } };
    if (op.marcaEntrada || op.marcaSalida) aplicarMarcasFila(d, op.marcaEntrada, op.marcaSalida);
    if (op.entrada) d.HoraEntradaProgramada = op.entrada;
    if (op.salidaHora) d.HoraSalidaProgramada = op.salidaHora;
    if (op.entrada || op.salidaHora || op.marcaEntrada || op.marcaSalida) {
      const E = aMinutos(d.HoraEntradaProgramada);
      const S = aMinutos(d.HoraSalidaProgramada);
      const P = aMinutos(d.PrimeraMarca);
      const U = num(d.CantidadMarcas) > 1 ? aMinutos(d.UltimaMarca) : null;
      d.MinutosTarde = E !== null && P !== null ? Math.max(0, P - E) : 0;
      d.MinutosSalidaAntes = S !== null && U !== null && (E === null || S > E) ? Math.max(0, S - U) : 0;
    }
    if (op.tardanza) d.MinutosTarde = 0;
    if (op.salida) d.MinutosSalidaAntes = 0;
    return d;
  }

  function metricasDia(d) {
    const ev = evaluarDia(d);
    const comp = compensacionDia(d);
    const extra = minutosExtra(d);
    const salida = ev.salida + ev.permiso;
    const usa = minutosUsaSaldo(d);
    return { falta: esSinMarca(d), tarde: ev.tarde, salida, compensa: comp.minutos, provisional: comp.breakPorRevisar,
      extra, usa, pagado: minutosPagadosAparte(d), saldo: extra - (ev.tarde + salida + comp.minutos + usa) };
  }

  function opcionesAjuste() {
    return {
      falta: $('hrAjFalta').checked, tardanza: $('hrAjTardanza').checked,
      salida: $('hrAjSalida').checked, extra: $('hrAjExtra').checked,
      entrada: $('hrAjHorarioOn').checked ? $('hrAjEntrada').value || '' : '',
      salidaHora: $('hrAjHorarioOn').checked ? $('hrAjSalidaHora').value || '' : '',
      usaDesde: $('hrAjUsaOn').checked ? $('hrAjUsaDesde').value || '' : '',
      usaHasta: $('hrAjUsaOn').checked ? $('hrAjUsaHasta').value || '' : '',
      marcaEntrada: $('hrAjMarcaOn').checked ? $('hrAjMarcaEntrada').value || '' : '',
      marcaSalida: $('hrAjMarcaOn').checked ? $('hrAjMarcaSalida').value || '' : '',
      pagoDesde: $('hrAjPagoOn').checked ? $('hrAjPagoDesde').value || '' : '',
      pagoHasta: $('hrAjPagoOn').checked ? $('hrAjPagoHasta').value || '' : ''
    };
  }

  function saldoTexto(min) {
    if (min > 0) return `a favor ${minutosTexto(min)}`;
    if (min < 0) return `debe ${minutosTexto(-min)}`;
    return 'sin saldo';
  }

  // Muestra los minutos de cada opcion, oculta las que no aplican y
  // compara el resultado del dia antes y despues del ajuste.
  function actualizarAjuste() {
    const r = ajusteEnEdicion;
    if (!r) return;
    const op = opcionesAjuste();
    const soloHorario = metricasDia(simularAjuste(r, { entrada: op.entrada, salidaHora: op.salidaHora,
      marcaEntrada: op.marcaEntrada, marcaSalida: op.marcaSalida }));
    const base = filaBase(r);
    const fila = (id, visible, txt) => {
      const mostrar = visible || $(id).checked;
      $(id + 'Fila').hidden = !mostrar;
      $(id + 'Fila').classList.toggle('is-on', $(id).checked);
      $(id + 'Min').textContent = txt || '';
    };
    const llego = hora(base.PrimeraMarca);
    const salio = num(base.CantidadMarcas) > 1 ? hora(base.UltimaMarca) : '';
    const salidaTotal = soloHorario.salida + soloHorario.usa;
    fila('hrAjFalta', soloHorario.falta, 'No tiene marcas este día');
    fila('hrAjTardanza', soloHorario.tarde > 0, `Llegó ${llego} · ${minutosTexto(soloHorario.tarde)} tarde`);
    fila('hrAjSalida', salidaTotal > 0, `Salió ${salio} · ${minutosTexto(salidaTotal)} antes`);
    fila('hrAjExtra', soloHorario.extra > 0, `Salió ${salio} · ${minutosTexto(soloHorario.extra)} extra`);
    // Horas a favor: si ya se toman solas (papeleta de vacaciones) no se ofrece
    const auto = usoSaldoVacaciones(base);
    $('hrAjUsaFila').hidden = !!auto.min && !$('hrAjUsaOn').checked;
    $('hrAjUsaFila').classList.toggle('is-on', $('hrAjUsaOn').checked);
    $('hrAjHorarioFila').classList.toggle('is-on', $('hrAjHorarioOn').checked);
    $('hrAjUsaCampos').hidden = !$('hrAjUsaOn').checked;
    $('hrAjHorarioCampos').hidden = !$('hrAjHorarioOn').checked;
    $('hrAjMarcaFila').classList.toggle('is-on', $('hrAjMarcaOn').checked);
    $('hrAjMarcaCampos').hidden = !$('hrAjMarcaOn').checked;
    // Pagadas aparte: solo si se quedo despues de su hora de salida
    const tiempoDespues = soloHorario.extra + minutosPagadosAparte(simularAjuste(r, op));
    $('hrAjPagoFila').hidden = !tiempoDespues && !$('hrAjPagoOn').checked && !minutosExtraBruto(filaBase(r));
    $('hrAjPagoFila').classList.toggle('is-on', $('hrAjPagoOn').checked);
    $('hrAjPagoCampos').hidden = !$('hrAjPagoOn').checked;
    const bm = filaBase(r);
    const sinSalida = num(bm.CantidadMarcas) < 2;
    $('hrAjMarcaTxt').textContent = num(bm.CantidadMarcas) === 0 ? 'No tiene marcas: registra entrada y salida'
      : sinSalida ? `Solo marcó ${hora(bm.PrimeraMarca)}: registra la que falta` : 'Registrar una entrada o salida omitida.';

    const antes = metricasDia(base);
    const filaDespues = simularAjuste(r, op);
    const despues = metricasDia(filaDespues);
    const marcasTxt = (d) => [1, 2, 3, 4, 5, 6, 7, 8].map((i) => hora(d['Marca' + i])).filter(Boolean).join(' · ') || 'sin marcas';
    const cambioMarcas = marcasTxt(base) !== marcasTxt(filaDespues);
    const partes = (m) => [
      m.falta ? 'falta' : '',
      m.tarde ? `tardanza ${minutosTexto(m.tarde)}` : '',
      m.salida ? `salida antes ${minutosTexto(m.salida)}` : '',
      m.compensa ? `por compensar ${minutosTexto(m.compensa)}${m.provisional ? ' (provisional)' : ''}` : '',
      m.usa ? `horas a favor usadas ${minutosTexto(m.usa)}` : '',
      m.extra ? `extra ${minutosTexto(m.extra)}` : '',
      m.pagado ? `pagadas aparte ${minutosTexto(m.pagado)}` : ''
    ].filter(Boolean).join(' · ') || 'sin descuentos';
    // Minutos del rango de horas a favor
    const ud = aMinutos(op.usaDesde);
    const uh = aMinutos(op.usaHasta);
    $('hrAjUsaMin').textContent = ud !== null && uh !== null
      ? (uh > ud ? `Se descuentan ${minutosTexto(uh - ud)} de su saldo` : '"Hasta" debe ser mayor que "desde"')
      : '';
    const pd = aMinutos(op.pagoDesde);
    const ph = aMinutos(op.pagoHasta);
    $('hrAjPagoMin').textContent = pd !== null && ph !== null
      ? (ph > pd ? `${minutosTexto(despues.pagado)} se pagan aparte y no suman a su saldo` : '"Hasta" debe ser mayor que "desde"')
      : '';
    const igual = JSON.stringify(antes) === JSON.stringify(despues);
    const clase = (m) => (m.saldo < 0 ? 'is-bad' : m.saldo > 0 ? 'is-ok' : '');
    const pendiente = extraPorAprobar(filaDespues) ? minutosExtraTolerado(filaDespues) : 0;
    const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
    const detalle = (m) => partes(m) === 'sin descuentos' ? [] : partes(m).split(' · ');
    const chips = (igual ? detalle(antes) : detalle(despues))
      .map((t) => `<span class="hr-imp-chip">${esc(cap(t))}</span>`).join('');
    $('hrAjPreview').innerHTML = `
      <div class="hr-imp__tit">Impacto en el balance del día</div>
      <div class="hr-imp__comp">
        <div class="hr-imp__caja"><small>Actual</small><strong class="${clase(antes)}">${esc(cap(saldoTexto(antes.saldo)))}</strong></div>
        <i class="fa-solid fa-arrow-right hr-imp__flecha" aria-hidden="true"></i>
        <div class="hr-imp__caja${igual ? '' : ' is-cambio'}"><small>Después del ajuste</small><strong class="${igual ? 'is-igual' : clase(despues)}">${igual ? 'Sin cambios' : esc(cap(saldoTexto(despues.saldo)))}</strong></div>
      </div>
      ${chips ? `<div class="hr-imp__chips">${chips}</div>` : ''}
      ${cambioMarcas ? `<p class="hr-imp__marcas">Marcas: ${esc(marcasTxt(base))} <i class="fa-solid fa-arrow-right" aria-hidden="true"></i> <b>${esc(marcasTxt(filaDespues))}</b></p>` : ''}
      ${pendiente ? `<p class="hr-imp__nota"><i class="fa-regular fa-clock" aria-hidden="true"></i> ${esc(minutosTexto(pendiente))} extra por aprobar: se aprueban aparte, desde el historial.</p>` : ''}`;
  }

  // Marcas del dia ya clasificadas y botones para ver las papeletas.
  function resumenMarcasAjuste(r, horario) {
    const b = HorariosMarcaciones.analizar(r);
    const hp = String(horario || '').split('-').map((x) => x.trim()).filter(Boolean);
    const progTxt = hp.length === 2 ? `${hp[0]} – ${hp[1]}` : 'Sin horario';
    const marcasDia = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => hora(r['Marca' + i])).filter(Boolean);
    const regTxt = marcasDia.length > 1 ? `${marcasDia[0]} – ${marcasDia[marcasDia.length - 1]}` : marcasDia.length ? `${marcasDia[0]} – sin salida` : 'Sin marcas';
    const cabecera = `<div class="hr-aj-horas2"><div><small>Horario programado</small><b>${esc(progTxt)}</b></div><div><small>Marcaciones registradas</small><b>${esc(regTxt)}</b></div></div>`;
    const piezas = [];
    if (b.entradaJornada) piezas.push(`<span><small>Entrada</small><b>${esc(b.entradaJornada)}</b></span>`);
    if (b.estado === 'porOrden' || (b.estado === 'revisar' && b.retornoBreak)) {
      piezas.push(`<span><small>Break</small><b>${esc(b.salidaBreak)} – ${esc(b.retornoBreak)}</b> ${esc(minutosTexto(b.minutosBreak))}</span>`);
    } else if (b.estado === 'sinBreak') {
      piezas.push('<span><small>Break</small><b>No tomó</b></span>');
    } else if (b.estado === 'sinRetorno') {
      piezas.push(`<span><small>Break</small><b>${esc(b.salidaBreak)}</b> sin regreso</span>`);
    }
    if (b.salidaJornada) piezas.push(`<span><small>Salida</small><b>${esc(b.salidaJornada)}</b></span>`);
    if (!piezas.length) piezas.push('<span><small>Marcas</small><b>Ninguna</b></span>');
    const repetidas = b.repetidas && b.repetidas.length ? `<p class="hr-sub">Repetidas: ${b.repetidas.map(esc).join(', ')}</p>` : '';
    const pdfs = tienePapeleta(r) && r.NumeroPapeleta
      ? '<div class="hr-papeleta-pdf">' + String(r.NumeroPapeleta).split('/').map((n) => n.trim()).filter(Boolean)
        .map((n) => '<button type="button" class="hr-btn hr-btn--sm" data-pdf="' + esc(r.DNI) + '|' + esc(r.Fecha) + '|' + esc(n) + '">' +
          '<i class="fa-regular fa-file-pdf" aria-hidden="true"></i> Ver papeleta N° ' + esc(n) + '</button>').join('') + '</div>'
      : '';
    return `${cabecera}${pdfs}`;
  }

  function abrirAjuste(dni, fecha) {
    const r = state.rows.find((x) => x.DNI === dni && x.Fecha === fecha);
    if (!r) return;
    ajusteEnEdicion = r;
    const a = r.Ajuste || {};
    const f = fechaPartes(fecha);
    const horario = a.HorarioOriginal || `${hora(r.HoraEntradaProgramada)}-${hora(r.HoraSalidaProgramada)}`;
    $('hrAjTitulo').textContent = r.Ajuste ? 'Editar ajuste' : 'Ajustar jornada';
    $('hrAjSub').textContent = fechaLarga(fecha).completa;
    $('hrAjNombre').textContent = r.Trabajador || '';
    $('hrAjCargo').textContent = tipoTitulo(r.Cargo || '');
    $('hrAjDia').innerHTML = resumenMarcasAjuste(filaBase(r), horario);
    $('hrAjFalta').checked = !!a.NoContarFalta;
    $('hrAjTardanza').checked = !!a.NoContarTardanza;
    $('hrAjSalida').checked = !!a.NoContarSalida;
    $('hrAjExtra').checked = !!a.NoContarExtra;
    const original = filaBase(r);
    $('hrAjEntrada').value = a.HoraEntrada || hora(original.HoraEntradaProgramada) || '';
    $('hrAjSalidaHora').value = a.HoraSalida || hora(original.HoraSalidaProgramada) || '';
    $('hrAjMarcaOn').checked = !!(a.MarcaEntrada || a.MarcaSalida);
    $('hrAjMarcaEntrada').value = a.MarcaEntrada || hora(original.PrimeraMarca) || '';
    $('hrAjMarcaSalida').value = a.MarcaSalida || (num(original.CantidadMarcas) > 1 ? hora(original.UltimaMarca) : '');
    $('hrAjHorarioOn').checked = !!(a.HoraEntrada || a.HoraSalida);
    $('hrAjUsaOn').checked = !!(a.UsaSaldoDesde && a.UsaSaldoHasta);
    // Rango sugerido: desde que salio hasta su hora de salida
    $('hrAjUsaDesde').value = a.UsaSaldoDesde || (num(r.CantidadMarcas) > 1 ? hora(r.UltimaMarca) : '');
    $('hrAjUsaHasta').value = a.UsaSaldoHasta || hora(r.HoraSalidaProgramada) || '';
    // Pagadas aparte: por defecto desde su hora de salida hasta su ultima marca
    $('hrAjPagoOn').checked = !!(a.PagoExtraDesde && a.PagoExtraHasta);
    $('hrAjPagoDesde').value = a.PagoExtraDesde || hora(original.HoraSalidaProgramada) || '';
    $('hrAjPagoHasta').value = a.PagoExtraHasta || (num(original.CantidadMarcas) > 1 ? hora(original.UltimaMarca) : '');
    $('hrAjMotivo').value = a.Motivo || '';
    $('hrAjObs').value = a.Observacion || '';
    $('hrAjQuitar').hidden = !r.Ajuste;
    $('hrAjError').hidden = true;
    actualizarAjuste();
    // El historial se oculta mientras se ajusta y vuelve al terminar
    if (!$('hrDrawer').hidden) {
      historialOculto = { scroll: $('hrDrawer').scrollTop, lista: $('hrDrawerTabla').scrollTop };
      $('hrDrawer').hidden = true;
      $('hrDrawerOverlay').hidden = true;
    }
    $('hrAjModal').hidden = false;
    $('hrAjOverlay').hidden = false;
    $('hrAjMotivo').focus();
  }

  let historialOculto = null;
  function cerrarAjuste() {
    ajusteEnEdicion = null;
    $('hrAjModal').hidden = true;
    $('hrAjOverlay').hidden = true;
    if (historialOculto && state.panel.dni) {
      $('hrDrawer').hidden = false;
      $('hrDrawerOverlay').hidden = false;
      $('hrDrawer').scrollTop = historialOculto.scroll;
      $('hrDrawerTabla').scrollTop = historialOculto.lista;
    }
    historialOculto = null;
  }

  function errorAjuste(msg) {
    $('hrAjError').textContent = msg;
    $('hrAjError').hidden = false;
  }

  async function guardarAjuste(e) {
    e.preventDefault();
    const r = ajusteEnEdicion;
    if (!r) return;
    const body = {
      dni: r.DNI,
      fecha: r.Fecha,
      noContarFalta: $('hrAjFalta').checked,
      noContarTardanza: $('hrAjTardanza').checked,
      noContarSalida: $('hrAjSalida').checked,
      noContarExtra: $('hrAjExtra').checked,
      horaEntrada: ($('hrAjHorarioOn').checked && $('hrAjEntrada').value) || null,
      horaSalida: ($('hrAjHorarioOn').checked && $('hrAjSalidaHora').value) || null,
      usaSaldoDesde: ($('hrAjUsaOn').checked && $('hrAjUsaDesde').value) || null,
      usaSaldoHasta: ($('hrAjUsaOn').checked && $('hrAjUsaHasta').value) || null,
      marcaEntrada: ($('hrAjMarcaOn').checked && $('hrAjMarcaEntrada').value) || null,
      marcaSalida: ($('hrAjMarcaOn').checked && $('hrAjMarcaSalida').value) || null,
      pagoExtraDesde: ($('hrAjPagoOn').checked && $('hrAjPagoDesde').value) || null,
      pagoExtraHasta: ($('hrAjPagoOn').checked && $('hrAjPagoHasta').value) || null,
      motivo: $('hrAjMotivo').value.trim(),
      observacion: $('hrAjObs').value.trim()
    };
    // Lo que quedo igual a SIGA no es un ajuste
    const orig = filaBase(r);
    const horarioIgual = $('hrAjHorarioOn').checked &&
      (body.horaEntrada || '') === hora(orig.HoraEntradaProgramada) && (body.horaSalida || '') === hora(orig.HoraSalidaProgramada);
    if (body.horaEntrada === hora(orig.HoraEntradaProgramada)) body.horaEntrada = null;
    if (body.horaSalida === hora(orig.HoraSalidaProgramada)) body.horaSalida = null;
    if (body.marcaEntrada && body.marcaEntrada === hora(orig.PrimeraMarca)) body.marcaEntrada = null;
    if (body.marcaSalida && num(orig.CantidadMarcas) > 1 && body.marcaSalida === hora(orig.UltimaMarca)) body.marcaSalida = null;
    if (body.marcaEntrada && body.marcaSalida && aMinutos(body.marcaSalida) <= aMinutos(body.marcaEntrada)) {
      errorAjuste('La hora de salida debe ser mayor que la de entrada.');
      return;
    }
    if (!!body.usaSaldoDesde !== !!body.usaSaldoHasta) {
      errorAjuste('Para usar horas a favor indica "desde" y "hasta".');
      return;
    }
    if (body.usaSaldoDesde && aMinutos(body.usaSaldoHasta) <= aMinutos(body.usaSaldoDesde)) {
      errorAjuste('En horas a favor, "hasta" debe ser mayor que "desde".');
      return;
    }
    if (!!body.pagoExtraDesde !== !!body.pagoExtraHasta ||
      (body.pagoExtraDesde && aMinutos(body.pagoExtraHasta) <= aMinutos(body.pagoExtraDesde))) {
      errorAjuste('En horas extra pagadas aparte indica "desde" y "hasta" ("hasta" mayor que "desde").');
      return;
    }
    if (!body.noContarFalta && !body.noContarTardanza && !body.noContarSalida && !body.noContarExtra &&
      !body.horaEntrada && !body.horaSalida && !body.usaSaldoDesde && !body.marcaEntrada && !body.marcaSalida &&
      !body.pagoExtraDesde) {
      errorAjuste(horarioIgual
        ? 'El horario que pusiste es igual al de SIGA: no cambia nada. Si olvidó marcar, usa "Registrar marca olvidada".'
        : 'Elige qué quieres hacer con este día.');
      return;
    }
    if (body.motivo.length < 5) {
      errorAjuste('Escribe el motivo del ajuste (mínimo 5 caracteres).');
      $('hrAjMotivo').focus();
      return;
    }
    $('hrAjGuardar').disabled = true;
    try {
      const response = await fetch(`${API_CONFIG.baseURL}/horarios/ajustes`, {
        method: 'POST', headers: getAuthHeaders(), body: JSON.stringify(body)
      });
      await handleResponse(response);
      cerrarAjuste();
      state.saldos.clear();
      refrescarSaldosTodos();
      limpiarTramos();
      await cargar(true);
    } catch (error) {
      errorAjuste(error?.message || 'No se pudo guardar el ajuste.');
    } finally {
      $('hrAjGuardar').disabled = false;
    }
  }

  async function quitarAjuste() {
    const r = ajusteEnEdicion;
    if (!r || !r.Ajuste) return;
    if (!confirm('¿Quitar este ajuste? El día volverá a calcularse con las marcas y el horario de SIGA.')) return;
    $('hrAjQuitar').disabled = true;
    try {
      const response = await fetch(`${API_CONFIG.baseURL}/horarios/ajustes/${r.Ajuste.IdAjuste}`, {
        method: 'DELETE', headers: getAuthHeaders()
      });
      await handleResponse(response);
      cerrarAjuste();
      state.saldos.clear();
      refrescarSaldosTodos();
      limpiarTramos();
      await cargar(true);
    } catch (error) {
      errorAjuste(error?.message || 'No se pudo quitar el ajuste.');
    } finally {
      $('hrAjQuitar').disabled = false;
    }
  }

  function renderPanel() {
    const dni = state.panel.dni;
    if (!dni) return;
    const dias = state.rows.filter((r) => r.DNI === dni)
      .sort((a, b) => String(b.Fecha).localeCompare(String(a.Fecha)));
    if (!dias.length) { cerrarPanel(); return; }
    const r0 = dias[0];
    const s = resumir(dias)[0];
    $('hrDrawerNombre').textContent = r0.Trabajador;
    $('hrDrawerSub').textContent = `${r0.DNI} · ${tipoTitulo(r0.Cargo)}`;
    const d = fechaPartes($('hrDesde').value);
    const h = fechaPartes($('hrHasta').value);
    // Fechas del historial = fechas de la pagina (se pueden cambiar desde aqui)
    if (document.activeElement !== $('hrDrawerDesde')) $('hrDrawerDesde').value = $('hrDesde').value;
    if (document.activeElement !== $('hrDrawerHasta')) $('hrDrawerHasta').value = $('hrHasta').value;
    state.panel.resumen = s;
    pintarCuenta();
    if ($('hrDesde').value > CORTE_SALDO) cargarSaldoAnterior(dni, $('hrDesde').value);
    const calculos = dias.map((r) => ({ fecha: fechaPartes(r.Fecha).corta, comp: compensacionDia(r) }))
      .filter(({ comp }) => comp.tramos.length);
    $('hrDrawerCompensacion').hidden = true; // el calculo ya no se muestra en el historial
    $('hrDrawerCalculo').innerHTML = calculos.map(({ fecha, comp }) => {
      const bruto = minutosTexto(comp.minutos + comp.breakNoUsado);
      const descuento = comp.breakNoUsado ? ` − ${minutosTexto(comp.breakNoUsado)} de break sin uso registrado` : '';
      const estado = comp.breakPorRevisar ? ' por compensar (provisional, break por revisar)' : ' por compensar';
      return `<li><strong>${fecha}</strong><span>${esc(comp.tramos.join(' · '))}</span><span>${bruto} de permiso${descuento} = <strong>${minutosTexto(comp.minutos)}${estado}</strong></span></li>`;
    }).join('');

    const f = state.panel.filtro;
    const cuenta = {
      '': dias.length,
      aprobar: dias.filter(extraPorAprobar).length,
      tarde: dias.filter(esTarde).length,
      sinmarca: dias.filter(esSinMarca).length,
      revisar: dias.filter(requiereRevision).length,
      salida: dias.filter(saleAntes).length,
      extra: dias.filter(tieneExtra).length,
      vacaciones: dias.filter(esVacaciones).length,
      papeleta: dias.filter(tienePapeleta).length
    };
    // Filtro en botones: solo los que tienen dias (y el activo)
    const FILTROS = [['', 'Todos'], ['aprobar', 'Por aprobar'], ['revisar', 'Por revisar'], ['sinmarca', 'Faltas'],
      ['tarde', 'Tardanzas'], ['salida', 'Salidas antes'], ['extra', 'Tiempo extra'], ['papeleta', 'Papeletas']];
    $('hrDrawerFiltros').innerHTML = FILTROS
      .filter(([v]) => v === '' || v === 'aprobar' || v === f || cuenta[v])
      .map(([v, t]) => `<option value="${v}"${v === f ? ' selected' : ''}>${t} (${cuenta[v] ?? 0})</option>`)
      .join('');

    const lista = dias.filter((r) => {
      if (f === 'aprobar') return extraPorAprobar(r);
      if (f === 'tarde') return esTarde(r);
      if (f === 'sinmarca') return esSinMarca(r);
      if (f === 'revisar') return requiereRevision(r);
      if (f === 'salida') return saleAntes(r);
      if (f === 'extra') return tieneExtra(r);
      if (f === 'vacaciones') return esVacaciones(r);
      if (f === 'papeleta') return tienePapeleta(r);
      return true;
    });

    const historial = $('hrDrawerTabla');
    const abiertos = new Set(Array.from(historial.querySelectorAll('details[open]'), (d) => d.dataset.fecha));
    historial.innerHTML = lista.length ? lista.map((r) => {
      const fp = fechaPartes(r.Fecha);
      const ent = hora(r.HoraEntradaProgramada);
      const sal = hora(r.HoraSalidaProgramada);
      const breakInfo = HorariosMarcaciones.analizar(r);
      const breakTexto = breakInfo.estado === 'porOrden'
        ? esc(breakInfo.salidaBreak + ' – ' + breakInfo.retornoBreak + ' · ' + minutosTexto(breakInfo.minutosBreak)) +
          (breakInfo.excesoBreak ? ' <span class="hr-sub hr-txt-warn">· ' + minutosTexto(breakInfo.excesoBreak) + ' más de 1 h</span>' : '')
        : breakInfo.estado === 'sinBreak'
          ? '<span title="' + esc(breakInfo.motivo) + '">No tomó break</span>'
        : breakInfo.estado === 'sinRetorno'
          ? '<span title="' + esc(breakInfo.motivo) + '">Salida ' + esc(breakInfo.salidaBreak) + '</span> <span class="hr-sub hr-txt-warn">· sin regreso</span>' +
            (breakInfo.retornoEstimado ? ' <span class="hr-sub">· estimado ' + esc(breakInfo.retornoEstimado) + '</span>' : '')
          : nota(breakInfo.estado === 'revisar' ? 'Por revisar' : 'Sin registro');
      const estado = requiereRevision(r) ? pill('Por revisar', 'warn') : celdaEstado(r);
      const dia = detalleDia(r);
      const fl = fechaLarga(r.Fecha);
      const pie = pieDia(r);
      return `
        <details class="hr-dia" data-fecha="${esc(r.Fecha)}" ${abiertos.has(r.Fecha) ? 'open' : ''}>
          <summary class="hr-dia__resumen">
            <span class="hr-dia__top">
              <span class="hr-dia__fecha" title="${fp.corta}"><strong>${fl.dm}</strong><small>${fp.dia}</small></span>
              <span class="hr-dia__estado">${estado}</span>
            </span>
            <span class="hr-dia__marcas">
              <span><small>Entrada</small><span>${celdaEntrada(r)}</span></span>
              <span><small>Refrigerio</small><span>${breakTexto}</span></span>
              <span><small>Salida</small><span>${celdaSalida(r, { sinExtra: true })}</span></span>
            </span>
            ${pie}
          </summary>
          <div class="hr-dia__detalle hr-dd">
            <div class="hr-dd__grid">
              <div><small>Horario programado</small><b>${ent || sal ? esc(ent + ' – ' + sal) : 'Sin horario'}</b></div>
              <div><small>Marcaciones</small><b>${num(r.CantidadMarcas) ? celdaMarcas(r) : 'Sin registros'}</b></div>
              <div><small>Balance diario</small>${balanceDiaHtml(r)}</div>
            </div>
            ${dia.avisos || dia.lista ? `<div class="hr-dd__notas">${dia.avisos}${dia.lista}</div>` : ''}
            ${r.Ajuste ? bloqueAjuste(r) : state.puedeAjustar ? `<div class="hr-dd__acc"><button type="button" class="hr-btn hr-btn--sm" data-ajustar="${esc(r.DNI)}|${esc(r.Fecha)}"><i class="fa-solid fa-pen" aria-hidden="true"></i> Ajustar día</button></div>` : ''}
            ${dia.papeleta ? `<div class="hr-dia__papeleta">${dia.papeleta}</div>` : ''}
          </div>
        </details>`;
    }).join('') : '<p class="hr-empty">No hay días con este filtro.</p>';
  }

  // Balance del dia: minutos netos y de que se componen
  function balanceDiaHtml(r) {
    const m = metricasDia(r);
    const det = [
      m.falta && !faltaJustificada(r) && !esVacaciones(r) ? 'Falta' : '',
      m.tarde ? `Tardanza ${minutosTexto(m.tarde)}` : '',
      m.salida ? `Salida antes ${minutosTexto(m.salida)}` : '',
      m.compensa ? `Por compensar ${minutosTexto(m.compensa)}` : '',
      m.usa ? `Horas a favor usadas ${minutosTexto(m.usa)}` : '',
      m.extra ? `Extra ${minutosTexto(m.extra)}` : '',
      extraPorAprobar(r) ? `Por aprobar ${minutosTexto(minutosExtraTolerado(r))}` : '',
      m.pagado ? `Pagadas aparte ${minutosTexto(m.pagado)}` : ''
    ].filter(Boolean);
    const cls = m.saldo > 0 ? 'is-ok' : m.saldo < 0 ? 'is-bad' : '';
    const lado = m.saldo > 0 ? ' a favor' : m.saldo < 0 ? ' en contra' : '';
    return `<b class="hr-dd__bal ${cls}">${minutosTexto(Math.abs(m.saldo))}<small>${lado}</small></b><span class="hr-dd__sub">${esc(det.join(' · ') || 'Sin descuentos')}</span>`;
  }

  // Pie de la tarjeta del dia: tiempo extra y boton para aprobarlo (3 areas).
  function pieDia(r) {
    const tolerado = minutosExtraTolerado(r);
    const pagado = minutosPagadosAparte(r);
    if (!tolerado && !pagado) return '';
    const partes = [];
    if (tolerado) {
      const txt = `+${minutosTexto(tolerado)} extra`;
      partes.push(extraPorAprobar(r) ? `<span class="hr-txt-pend">${txt} · por aprobar</span>`
        : requiereAprobarExtra(r) ? `<span class="hr-txt-ok" title="${esc(aprobadoPorTexto(r.Ajuste))}">${txt} · aprobado${r.Ajuste.ExtraAprobadoPor ? ` por ${esc(r.Ajuste.ExtraAprobadoPor)}` : ''}</span>`
          : `<span class="hr-txt-ok">${txt}</span>`);
    }
    if (pagado) partes.push(`<span class="hr-txt-pago">${minutosTexto(pagado)} pagadas aparte</span>`);
    return `<span class="hr-dia__pie"><span class="hr-dia__pie-txt">${partes.join('<span aria-hidden="true"> · </span>')}</span>${botonExtra(r)}</span>`;
  }

  // Boton para aprobar (o quitar) las horas extra del dia en las 3 areas.
  function botonExtra(r) {
    if (!requiereAprobarExtra(r) || !state.puedeAjustar) return '';
    return extraAprobado(r)
      ? `<button type="button" class="hr-extra-btn is-ok" data-aprobar="${esc(r.DNI)}|${esc(r.Fecha)}|0" title="Aprobado por ${esc(aprobadoPorTexto(r.Ajuste))}. Clic para quitar la aprobación"><i class="fa-solid fa-check" aria-hidden="true"></i> Aprobado</button>`
      : `<button type="button" class="hr-extra-btn" data-aprobar="${esc(r.DNI)}|${esc(r.Fecha)}|1"><i class="fa-solid fa-check" aria-hidden="true"></i> Aprobar</button>`;
  }

  // "jrua · 17/12/2026 10:15"
  function aprobadoPorTexto(a) {
    if (!a || !a.ExtraAprobado) return '';
    const quien = a.ExtraAprobadoNombre || a.ExtraAprobadoPor || '';
    const f = a.ExtraAprobadoFecha ? new Date(a.ExtraAprobadoFecha) : null;
    const cuando = f && !isNaN(f) ? `${f.toLocaleDateString('es-PE')} ${f.toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' })}` : '';
    return [quien, cuando].filter(Boolean).join(' · ');
  }

  // Confirmacion con SweetAlert2 (si no cargo, usa confirm del navegador)
  async function confirmarExtra(aprobar, r) {
    const min = minutosTexto(minutosExtraTolerado(r));
    if (!window.Swal) {
      return confirm(aprobar ? `¿Aprobar ${min} de horas extra?` : '¿Quitar la aprobación? Ese tiempo extra dejará de sumar a favor.');
    }
    const html = `
      <div class="hr-ap">
        <div class="hr-ap__head">
          <span class="hr-ap__ic ${aprobar ? '' : 'is-bad'}"><i class="fa-regular ${aprobar ? 'fa-clock' : 'fa-circle-xmark'}" aria-hidden="true"></i></span>
          <h2 class="hr-ap__tit" id="hrApTit">${aprobar ? 'Aprobar horas extra' : 'Quitar aprobación'}</h2>
        </div>
        <p class="hr-ap__nombre">${esc(tipoTitulo(r.Trabajador))}</p>
        <p class="hr-ap__fecha"><i class="fa-regular fa-calendar" aria-hidden="true"></i> ${esc(fechaLarga(r.Fecha).completa)}</p>
        <div class="hr-ap__caja">
          <div class="hr-ap__cols">
            <div><span>Salida programada</span><b>${esc(hora(r.HoraSalidaProgramada) || '—')}</b></div>
            <div><span>Salida registrada</span><b>${esc(hora(r.UltimaMarca) || '—')}</b></div>
          </div>
          <div class="hr-ap__total"><span>Tiempo adicional</span><b class="${aprobar ? 'is-ok' : 'is-bad'}">${aprobar ? '+' : '−'}${esc(min)}</b></div>
        </div>
        <p class="hr-ap__info"><i class="fa-solid fa-circle-info" aria-hidden="true"></i> ${aprobar ? 'Se añadirá al balance de horas del trabajador.' : 'Dejará de sumar al balance de horas del trabajador.'}</p>
      </div>`;
    const res = await Swal.fire({
      html,
      showCloseButton: true,
      showCancelButton: true,
      confirmButtonText: aprobar ? '<i class="fa-solid fa-check"></i> Aprobar horas' : '<i class="fa-solid fa-rotate-left"></i> Quitar aprobación',
      cancelButtonText: 'Cancelar',
      reverseButtons: true,
      focusCancel: !aprobar,
      allowOutsideClick: false,
      buttonsStyling: false,
      width: 460,
      customClass: { popup: 'hr-swal hr-swal--ap', htmlContainer: 'hr-swal__html', actions: 'hr-swal__acciones',
        confirmButton: aprobar ? 'hr-swal-verde' : 'hr-swal-bad', cancelButton: 'hr-swal-cancel', closeButton: 'hr-swal__cerrar' },
      didOpen: (popup) => popup.setAttribute('aria-labelledby', 'hrApTit')
    });
    return res.isConfirmed;
  }

  function avisoExtra(aprobar, r) {
    const texto = aprobar ? `Horas extra aprobadas: ${r.Trabajador}` : 'Aprobación quitada';
    if (!window.Swal) return;
    Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: texto, showConfirmButton: false, timer: 2500, timerProgressBar: true,
      customClass: { popup: 'hr-swal' } });
  }

  async function aprobarExtra(btn) {
    const [dni, fecha, valor] = btn.dataset.aprobar.split('|');
    const aprobar = valor === '1';
    const fila = state.rows.find((x) => x.DNI === dni && x.Fecha === fecha);
    if (fila && !(await confirmarExtra(aprobar, fila))) return;
    btn.disabled = true;
    try {
      const response = await fetch(`${API_CONFIG.baseURL}/horarios/ajustes/extra`, {
        method: 'POST', headers: getAuthHeaders(), body: JSON.stringify({ dni, fecha, aprobar })
      });
      await handleResponse(response);
      state.saldos.clear();
      refrescarSaldosTodos();
      limpiarTramos();
      await cargar(true);
      if (fila) avisoExtra(aprobar, fila);
    } catch (error) {
      const msg = error?.message || 'No se pudo guardar la aprobación.';
      if (window.Swal) Swal.fire({ icon: 'error', title: 'No se pudo guardar', text: msg, customClass: { popup: 'hr-swal', confirmButton: 'hr-swal-ok' }, buttonsStyling: false });
      else alert(msg);
      btn.disabled = false;
    }
  }

  function abrirPanel(dni) {
    state.panel = { dni, filtro: '' };
    $('hrDrawerTabla').replaceChildren();
    $('hrDrawerCompensacion').open = false;
    $('hrDrawer').hidden = false;
    $('hrDrawerOverlay').hidden = false;
    document.body.classList.add('hr-no-scroll');
    renderPanel();
    $('hrDrawerTabla').scrollTop = 0;
    $('hrDrawerCerrar').focus();
  }

  function cerrarPanel() {
    state.panel.dni = null;
    $('hrDrawer').hidden = true;
    $('hrDrawerOverlay').hidden = true;
    document.body.classList.remove('hr-no-scroll');
  }

  // ---------- render general ----------
  function render() {
    if (state.vista === 'saldos') { renderSaldos(); return; }
    const rows = filasFiltradas();
    if (state.vista === 'detalle') renderDetalle(rows);
    else renderResumen(rows);
  }

  function mostrarMensaje(html) {
    if (state.vista === 'saldos') return; // la pestaña Saldos muestra su propio estado
    const tabla = state.vista === 'detalle' ? $('hrTablaDetalle') : $('hrTablaResumen');
    const cols = state.vista === 'detalle' ? 6 : 7;
    tabla.querySelector('tbody').innerHTML = `<tr><td colspan="${cols}" class="hr-empty">${html}</td></tr>`;
  }

  function llenarAreas() {
    const select = $('hrArea');
    const actual = select.value;
    const areas = [...new Set(state.rows.map((r) => r.AreaERP).filter(Boolean))].sort();
    select.innerHTML = '<option value="">Todas las áreas</option>' +
      areas.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
    select.value = areas.includes(actual) ? actual : '';
    // Solo ADMIN / RRHH (acceso a todo) eligen area; los jefes ya vienen filtrados por su rol.
    select.hidden = !state.todos || areas.length < 2;
    if (select.hidden) select.value = '';

    // Mismo listado de areas en la pestaña Saldos de horas
    const sel2 = $('hrSaldosArea');
    const actual2 = sel2.value;
    sel2.innerHTML = '<option value="">Todas las áreas</option>' +
      areas.map((a) => `<option value="${esc(a)}">${esc(areaCorta(a))}</option>`).join('');
    sel2.value = areas.includes(actual2) ? actual2 : '';
    $('hrSaldosAreaCampo').hidden = select.hidden;
    if (select.hidden) sel2.value = '';
  }

  // ---------- tiempo real ----------
  function pintarEstadoVivo(error) {
    const el = $('hrActualizado');
    if (!el) return;
    if (error) {
      el.innerHTML = '<span class="hr-live hr-live--off"></span>Sin conexión, reintentando';
      return;
    }
    if (!state.ultimaCarga) { el.textContent = ''; return; }
    const seg = Math.round((Date.now() - state.ultimaCarga) / 1000);
    const hace = seg < 10 ? 'ahora' : seg < 60 ? `hace ${seg} s` : `hace ${Math.floor(seg / 60)} min`;
    el.innerHTML = `<span class="hr-live"></span>En vivo · actualizado ${hace}`;
  }

  // silencioso = refresco automatico: no muestra "Cargando" ni mueve la pagina.
  async function cargar(silencioso = false) {
    if (state.cargando) return;
    const desde = $('hrDesde').value;
    const hasta = $('hrHasta').value;
    if (!desde || !hasta) return;

    state.cargando = true;
    if (!silencioso) {
      state.saldos.clear();
      state.saldosTodos = null;
      state.pagina = 1;
      $('btnHrActualizar').disabled = true;
      mostrarMensaje('<i class="fa-solid fa-spinner fa-spin"></i>Cargando horarios…');
    }
    try {
      const qs = new URLSearchParams({ desde, hasta });
      const response = await fetch(`${API_CONFIG.baseURL}/horarios?${qs}`, {
        method: 'GET',
        headers: getAuthHeaders(),
        cache: 'no-store'
      });
      const data = await handleResponse(response);
      state.rows = Array.isArray(data?.data) ? data.data : [];
      state.todos = !Array.isArray(data?.areas);
      state.puedeAjustar = data?.puedeAjustar === true;
      $('btnHrPermisos').hidden = data?.esAdmin !== true;
      state.ultimaCarga = Date.now();
      // Lo que ya esta en pantalla sirve tambien para la pestaña Saldos
      tramosCache.set(`${desde}|${hasta}`, Promise.resolve(state.rows));
      llenarAreas();
      render();
      renderPanel();
      pintarEstadoVivo(false);
      if (!silencioso) precargarSaldoAnterior();
    } catch (error) {
      if (silencioso) {
        pintarEstadoVivo(true);
      } else {
        state.rows = [];
        mostrarMensaje(`<i class="fa-solid fa-triangle-exclamation"></i>${esc(error?.message || 'No se pudo cargar el horario')}`);
      }
    } finally {
      state.cargando = false;
      $('btnHrActualizar').disabled = false;
    }
  }

  // Cambios de otros usuarios (ajustes, aprobaciones): se revisan cada 10 s
  const VERSION_MS = 10 * 1000;
  async function revisarVersion() {
    if (document.visibilityState !== 'visible' || state.cargando) return;
    try {
      const r = await fetch(`${API_CONFIG.baseURL}/horarios/version`, { headers: getAuthHeaders(), cache: 'no-store' });
      if (!r.ok) return;
      const { version } = await r.json();
      if (!version) return;
      if (state.version && state.version !== version) {
        state.saldos.clear();
        refrescarSaldosTodos();
        limpiarTramos();
        await cargar(true);
        if (state.vista === 'saldos') renderSaldos();
        if (state.panel.dni && $('hrDesde').value > CORTE_SALDO) cargarSaldoAnterior(state.panel.dni, $('hrDesde').value);
      }
      state.version = version;
    } catch (e) { /* sin conexion: se reintenta en el siguiente ciclo */ }
  }

  function iniciarTiempoReal() {
    revisarVersion();
    setInterval(revisarVersion, VERSION_MS);
    setInterval(() => {
      if (document.visibilityState === 'visible') cargar(true);
    }, REFRESCO_MS);
    setInterval(() => pintarEstadoVivo(false), 15 * 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.ultimaCarga && Date.now() - state.ultimaCarga > REFRESCO_MS) {
        cargar(true);
      }
    });
  }

  function cambiarVista(vista) {
    state.vista = vista;
    document.querySelectorAll('.hr-tab').forEach((b) => {
      const activo = b.dataset.vista === vista;
      b.classList.toggle('active', activo);
      b.setAttribute('aria-selected', activo ? 'true' : 'false');
    });
    $('hrCardDetalle').hidden = vista !== 'detalle';
    $('hrCardResumen').hidden = vista !== 'resumen';
    $('hrCardSaldos').hidden = vista !== 'saldos';
    // La pestaña Saldos de horas tiene sus propios filtros
    $('hrToolbar').hidden = vista === 'saldos';
    state.pagina = 1;
    render();
  }

  function init() {
    fillTopbarUser();
    const hoy = new Date();
    $('hrDesde').value = isoLocal(new Date(hoy.getFullYear(), hoy.getMonth(), 1));
    $('hrHasta').value = isoLocal(hoy);

    let buscarTimer = null;
    const reRender = () => { state.pagina = 1; render(); };

    $('btnHrActualizar').addEventListener('click', () => { limpiarTramos(); cargar(false); });
    $('hrDesde').addEventListener('change', () => cargar(false));
    // Cambiar el periodo desde el historial: actualiza la pagina y recarga
    const cambiarPeriodoPanel = () => {
      const d = $('hrDrawerDesde').value;
      const h = $('hrDrawerHasta').value;
      if (!d || !h) return;
      if (d > h) { $('hrDrawerHasta').value = d; }
      $('hrDesde').value = d;
      $('hrHasta').value = $('hrDrawerHasta').value;
      cargar(false);
    };
    $('hrDrawerDesde').addEventListener('change', cambiarPeriodoPanel);
    $('hrDrawerHasta').addEventListener('change', cambiarPeriodoPanel);
    $('hrHasta').addEventListener('change', () => cargar(false));
    $('hrBuscar').addEventListener('input', () => { clearTimeout(buscarTimer); buscarTimer = setTimeout(reRender, 150); });
    $('hrArea').addEventListener('change', reRender);
    $('hrFiltro').addEventListener('change', reRender);

    document.querySelectorAll('.hr-tab').forEach((b) => b.addEventListener('click', () => cambiarVista(b.dataset.vista)));

    document.querySelectorAll('#hrTablaResumen th.sortable').forEach((th) => th.addEventListener('click', () => {
      const campo = th.dataset.orden;
      if (state.orden.campo === campo) state.orden.dir = state.orden.dir === 'asc' ? 'desc' : 'asc';
      else state.orden = { campo, dir: campo === 'Trabajador' ? 'asc' : 'desc' };
      reRender();
    }));

    // Paginacion
    $('hrPagerPages').addEventListener('click', (e) => {
      const btn = e.target.closest('.hr-page');
      if (!btn || btn.disabled) return;
      state.pagina = Number(btn.dataset.p) || 1;
      render();
      document.querySelector('.hr-tabsbar').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    $('hrPorPagina').addEventListener('change', (e) => {
      state.porPagina = Number(e.target.value) || 10;
      reRender();
    });

    // Abrir historial al hacer clic (o Enter) en una fila
    const abrirDesdeFila = (e) => {
      const fila = e.target.closest('tr.hr-clickable');
      if (fila) abrirPanel(fila.dataset.dni);
    };
    ['hrTablaDetalle', 'hrTablaResumen', 'hrTablaSaldos'].forEach((id) => {
      $(id).addEventListener('click', abrirDesdeFila);
      $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('tr.hr-clickable')) abrirDesdeFila(e); });
    });

    $('hrDrawerCerrar').addEventListener('click', cerrarPanel);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (document.getElementById('hrPdfOverlay')) cerrarPdf();
      else if (!$('hrAjModal').hidden) cerrarAjuste();
      else if (!$('hrPermModal').hidden) cerrarPermisos();
      else if (state.panel.dni) cerrarPanel();
    });
    $('hrDrawerFiltros').addEventListener('change', (e) => {
      state.panel.filtro = e.target.value;
      renderPanel();
      $('hrDrawerTabla').scrollTop = 0;
    });
    // "Revisar pendientes": muestra solo los dias con extra por aprobar
    $('hrDrawerStats').addEventListener('click', (e) => {
      if (!e.target.closest('[data-ver-pendientes]')) return;
      state.panel.filtro = 'aprobar';
      renderPanel();
      $('hrDrawerTabla').scrollIntoView({ block: 'start', behavior: 'smooth' });
    });

    $('btnHrExportar').addEventListener('click', () => exportarExcel());
    $('hrDrawerExportar').addEventListener('click', () => {
      const filas = state.rows.filter((r) => r.DNI === state.panel.dni);
      if (filas.length) exportarExcel(filas);
    });

    // Pestaña Saldos: filtro, orden y recuadros de totales
    $('hrSaldosTot').addEventListener('click', (e) => {
      const box = e.target.closest('[data-saldo]');
      if (!box) return;
      state.saldosFiltro = state.saldosFiltro === box.dataset.saldo ? '' : box.dataset.saldo;
      reRender();
    });
    $('hrSaldosEstado').addEventListener('change', (e) => { state.saldosFiltro = e.target.value; reRender(); });
    $('hrSaldosOrden').addEventListener('click', () => {
      state.saldosOrden = state.saldosOrden === 'mayor' ? 'nombre' : 'mayor';
      reRender();
    });
    let buscarSaldo = null;
    $('hrSaldosBuscar').addEventListener('input', () => { clearTimeout(buscarSaldo); buscarSaldo = setTimeout(reRender, 150); });
    $('hrSaldosArea').addEventListener('change', reRender);
    // Fecha de corte = fecha "Hasta" de la pagina
    $('hrSaldosCorte').addEventListener('change', (e) => {
      if (!e.target.value) return;
      $('hrHasta').value = e.target.value;
      if ($('hrDesde').value > e.target.value) $('hrDesde').value = e.target.value.slice(0, 8) + '01';
      cargar(false);
    });
    $('hrSaldosPermisos').addEventListener('click', abrirPermisos);

    // Permisos de ajuste (solo ADMIN / RRHH)
    $('btnHrPermisos').addEventListener('click', abrirPermisos);
    $('hrPermCerrar').addEventListener('click', cerrarPermisos);
    $('hrPermListo').addEventListener('click', cerrarPermisos);
    $('hrPermTabla').addEventListener('change', async (e) => {
      const chk = e.target.closest('input[data-logon]');
      if (!chk) return;
      chk.disabled = true;
      $('hrPermError').hidden = true;
      try {
        const response = await fetch(`${API_CONFIG.baseURL}/horarios/permisos-ajuste`, {
          method: 'PUT', headers: getAuthHeaders(),
          body: JSON.stringify({ userLogon: chk.dataset.logon, activo: chk.checked })
        });
        await handleResponse(response);
        await cargarPermisos();
      } catch (error) {
        chk.checked = !chk.checked;
        $('hrPermError').textContent = error?.message || 'No se pudo guardar el permiso.';
        $('hrPermError').hidden = false;
      } finally {
        chk.disabled = false;
      }
    });

    // Ajustes manuales
    $('hrDrawerTabla').addEventListener('click', (e) => {
      const apr = e.target.closest('[data-aprobar]');
      if (apr) {
        e.preventDefault(); // esta dentro del resumen del dia: no abrir / cerrar
        e.stopPropagation();
        aprobarExtra(apr);
        return;
      }
      const pdf = e.target.closest('[data-pdf]');
      if (pdf) {
        const [dniPdf, fechaPdf, numero] = pdf.dataset.pdf.split('|');
        verPdfPapeleta(dniPdf, fechaPdf, numero, pdf);
        return;
      }
      const btn = e.target.closest('[data-ajustar]');
      if (!btn) return;
      const [dni, fecha] = btn.dataset.ajustar.split('|');
      abrirAjuste(dni, fecha);
    });
    $('hrAjForm').addEventListener('submit', guardarAjuste);
    $('hrAjCerrar').addEventListener('click', cerrarAjuste);
    $('hrAjCancelar').addEventListener('click', cerrarAjuste);
    $('hrAjQuitar').addEventListener('click', quitarAjuste);
    ['hrAjFalta', 'hrAjTardanza', 'hrAjSalida', 'hrAjExtra', 'hrAjEntrada', 'hrAjSalidaHora', 'hrAjUsaDesde', 'hrAjUsaHasta', 'hrAjMotivo']
      .forEach((id) => $(id).addEventListener('input', () => { $('hrAjError').hidden = true; }));
    ['hrAjFalta', 'hrAjTardanza', 'hrAjSalida', 'hrAjExtra', 'hrAjUsaOn', 'hrAjHorarioOn', 'hrAjMarcaOn', 'hrAjEntrada', 'hrAjSalidaHora',
      'hrAjUsaDesde', 'hrAjUsaHasta', 'hrAjMarcaEntrada', 'hrAjMarcaSalida', 'hrAjPagoOn', 'hrAjPagoDesde', 'hrAjPagoHasta']
      .forEach((id) => $(id).addEventListener('change', actualizarAjuste));
    ['hrAjMarcaOn', 'hrAjMarcaEntrada', 'hrAjMarcaSalida', 'hrAjHorarioOn', 'hrAjUsaOn', 'hrAjPagoOn', 'hrAjPagoDesde', 'hrAjPagoHasta']
      .forEach((id) => $(id).addEventListener('input', () => { $('hrAjError').hidden = true; }));
    $('hrAjChips').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-motivo]');
      if (!chip) return;
      const txt = $('hrAjMotivo').value.trim();
      const motivo = chip.dataset.motivo;
      if (!txt.includes(motivo)) $('hrAjMotivo').value = txt ? `${txt}. ${motivo}` : motivo;
      $('hrAjError').hidden = true;
      $('hrAjMotivo').focus();
    });
    $('hrAjDia').addEventListener('click', (e) => {
      const pdf = e.target.closest('[data-pdf]');
      if (!pdf) return;
      const [dniPdf, fechaPdf, numero] = pdf.dataset.pdf.split('|');
      verPdfPapeleta(dniPdf, fechaPdf, numero, pdf);
    });

    cargar(false);
    iniciarTiempoReal();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

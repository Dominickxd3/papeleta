/*
  Fecha: 2026-12-17
  Tabla: dbo.TBL_GGHH_HorarioAjuste (DB_GP_Trabajos_TEST, 10.10.1.6)

  "Usar horas a favor": el trabajador sale antes usando su tiempo extra
  acumulado. Ej.: papeleta de 1/2 dia a cuenta de vacaciones desde las 11:00,
  pero salio 09:32; de 09:30 a 11:00 usa sus horas a favor.
  Los minutos entre UsaSaldoDesde y UsaSaldoHasta se restan de su saldo.
  Solo agrega columnas (no cambia datos existentes).
*/
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
IF COL_LENGTH('dbo.TBL_GGHH_HorarioAjuste', 'UsaSaldoDesde') IS NULL
    ALTER TABLE dbo.TBL_GGHH_HorarioAjuste ADD UsaSaldoDesde char(5) NULL;
GO
IF COL_LENGTH('dbo.TBL_GGHH_HorarioAjuste', 'UsaSaldoHasta') IS NULL
    ALTER TABLE dbo.TBL_GGHH_HorarioAjuste ADD UsaSaldoHasta char(5) NULL;
GO

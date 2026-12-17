-- Horas extra pagadas aparte: rango (HH:MM) que se paga por separado y no suma al saldo.
-- Ejecutar en 10.10.1.6, base DB_GP_Trabajos_TEST. Solo agrega columnas.
USE DB_GP_Trabajos_TEST;
GO
IF COL_LENGTH('dbo.TBL_GGHH_HorarioAjuste', 'PagoExtraDesde') IS NULL
  ALTER TABLE dbo.TBL_GGHH_HorarioAjuste ADD PagoExtraDesde char(5) NULL, PagoExtraHasta char(5) NULL;
GO

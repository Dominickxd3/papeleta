-- Observacion opcional del ajuste de horario (nota para tener en cuenta)
IF COL_LENGTH('dbo.TBL_GGHH_HorarioAjuste', 'Observacion') IS NULL
  ALTER TABLE dbo.TBL_GGHH_HorarioAjuste ADD Observacion nvarchar(500) NULL;
GO

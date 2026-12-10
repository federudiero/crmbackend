# Operación nueva, oportunidades e histórico

## Contrato de datos

No se migra ni se sobrescribe el histórico. `contacts` mantiene la identidad estable del cliente y cada consulta comercial nueva se representa con un documento independiente en `conversations`.

Campos del ciclo operativo:

- `opportunityId` / `operationalCycleId`: identidad inmutable del ciclo.
- `opportunityStartedAt`: primer ingreso de esa oportunidad.
- `baseConversationId`: identidad compuesta por Phone Number ID y teléfono del cliente.
- `customerIdentityId`: hash estable del teléfono normalizado.
- `cycleNumber`: ordinal por cliente y número empresarial.
- `isReturningCustomer`: indica que existía un ciclo o registro anterior.
- `previousConversationId`: vínculo al ciclo anterior, sin copiar su venta ni su estado.

`crmOpportunityPointers/{baseConversationId}` conserva únicamente el puntero a la oportunidad activa. La creación se ejecuta en la misma transacción que `gestionEventos/meta_in_<wamid>`; por eso un reintento del webhook no puede crear otra oportunidad.

Una oportunidad se considera cerrada cuando tiene `gestionStatus` en `vendido`, `no_interesa` o `numero_incorrecto`, `sold=true`, o `crmOutcome` en `Vendido`, `Perdido`, `Congelado` o `Fantasma`. El siguiente mensaje entrante abre otro ciclo. Los mensajes de una oportunidad abierta continúan el mismo ciclo.

Las sesiones `chatbotSessions`, los pedidos `chatbotPedidos` y los eventos del runtime guardan `opportunityId`. El documento de sesión sigue usando como ID la conversación operativa, que es única por oportunidad.

## Variables necesarias

Backend:

```text
CRM_OPERATION_START_AT=<FECHA_ISO_8601_APROBADA_CON_ZONA_HORARIA>
CHATBOT_RUNTIME_ENABLED=false
CHATBOT_SEND_ENABLED=false
CHATBOT_ALLOWED_PHONE_IDS=
META_MARKETING_ENABLED=false
META_MARKETING_ACCESS_TOKEN=
META_AD_ACCOUNT_IDS=
META_APP_ID=
META_APP_SECRET=
META_GRAPH_API_VERSION=vNN.N
```

`CRM_OPERATION_START_AT` exige fecha ISO 8601 completa con zona horaria. Sin esa variable no se crean oportunidades nuevas ni se habilitan mutaciones del histórico. Los flags del chatbot deben permanecer en `false` hasta validar Meta, coexistencia y un número piloto.

Antes de leer campañas, el backend valida el token con `debug_token` y exige el permiso efectivo `ads_read`. Si falta, no consulta cuentas, campañas, anuncios ni insights.

## Despliegue seguro

1. Confirmar la edición y el proyecto Firestore reales con una cuenta Firebase autenticada.
2. Respaldar las variables actuales de Vercel y registrar la fecha/hora de corte aprobada por el negocio.
3. Configurar `CRM_OPERATION_START_AT`; mantener deshabilitados runtime y envíos del chatbot.
4. Desplegar primero el backend en Preview.
5. Enviar un webhook firmado de un contacto de prueba y verificar una sola creación en `gestionEventos`, `crmOpportunityPointers`, `contacts` y `conversations`.
6. Reenviar el mismo `wamid` y comprobar que no se crea otro ciclo.
7. Marcar la oportunidad de prueba como cerrada y enviar otro `wamid`; comprobar que el histórico anterior no cambia.
8. Probar dos Phone Number ID con el mismo teléfono y confirmar el aislamiento de ciclos.
9. Desplegar el frontend y validar las vistas `Operación nueva` e `Histórico anterior`.
10. Habilitar Meta Marketing únicamente después de verificar `ads_read` y las cuentas permitidas.
11. Habilitar el chatbot, si se autoriza, primero sin envíos y solo para el número piloto.

## Rollback

1. Establecer `CHATBOT_SEND_ENABLED=false`, `CHATBOT_RUNTIME_ENABLED=false` y `META_MARKETING_ENABLED=false`.
2. Revertir el despliegue de backend y frontend desde Vercel; no borrar documentos Firestore.
3. Conservar `crmOpportunityPointers`, oportunidades, sesiones, pedidos y eventos para auditoría.
4. Si el corte fue incorrecto, corregir `CRM_OPERATION_START_AT` y volver a desplegar. No reescribir el histórico ni ejecutar migraciones destructivas.

No se realizó commit, push, deploy ni activación de números reales como parte de esta entrega.

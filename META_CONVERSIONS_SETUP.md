# Meta Conversions API para WhatsApp

La integración crea `Purchase` únicamente cuando una oportunidad actual cumple simultáneamente:

- `sold === true`, `gestionStatus === "vendido"` o `crmOutcome === "Vendido"`;
- facturación confirmada mayor que cero y moneda ISO de tres letras;
- `ctwa_clid` en la primera referencia publicitaria;
- WABA ID capturado por el webhook;
- fecha real de la venta ingresada explícitamente con la facturación confirmada (la hora automática de confirmación no habilita el envío);
- identificador de oportunidad.

No existe backfill ni barrido de ventas anteriores. El envío se evalúa después de una nueva acción explícita de venta o facturación. El feature flag está apagado por defecto.

## Variables de entorno backend

```text
META_CONVERSIONS_ENABLED=false
META_GRAPH_API_VERSION=v27.0
META_CONVERSIONS_ACCESS_TOKEN=<system-user-token>
META_CONVERSIONS_PARTNER_AGENT=<nombre-asignado-por-Meta>
META_CONVERSIONS_DATASETS_JSON=[{"wabaId":"<WABA_ID>","phoneNumberIds":["<PHONE_NUMBER_ID>"],"datasetId":"<DATASET_ID>"}]
META_CONVERSIONS_TEST_EVENT_CODE=<opcional-solo-validacion>
```

Para tokens distintos por dataset, una ruta puede declarar `"tokenEnv":"META_CONVERSIONS_TOKEN_MARCA_A"`; esa variable debe existir solo en el backend. La coincidencia por `phoneNumberIds` tiene prioridad sobre WABA.

## Persistencia e idempotencia

- Colección server-only: `metaConversionEvents`.
- ID determinístico: hash SHA-256 de la oportunidad comercial.
- `event_id` productivo estable en todos los reintentos y en ambos mecanismos de venta. Los eventos de prueba usan un ID derivado distinto para no deduplicar la conversión productiva posterior.
- Lease transaccional de 60 segundos para evitar envíos concurrentes.
- Errores temporales quedan como `retry_pending` con backoff; un administrador puede procesarlos en lotes limitados desde Publicidad o reintentar un evento individual reutilizando el mismo `event_id`.
- Una respuesta exitosa deja el evento en `sent` y no vuelve a enviarse.

La atribución (`crmOpportunityAttributionEvidence`) y la confirmación comercial (`crmSaleConfirmations`) también se guardan en colecciones server-only. El envío no confía en campos de `conversations` que un cliente web pudiera modificar.

La colección no contiene access tokens. El payload persistido contiene `ctwa_clid`, importe, moneda y el identificador de oportunidad; por eso las reglas cliente deben denegar toda lectura/escritura.

## Configuración externa pendiente

1. En Meta Business/Events Manager, crear o seleccionar el dataset correcto para cada WABA o número y asignarlo al usuario del sistema que realizará la carga.
2. En Meta Developers, verificar los permisos `whatsapp_business_management` y `whatsapp_business_manage_events`, el Marketing API Access Tier, y que la app/token tengan acceso al dataset y a los activos correspondientes.
3. Solicitar o confirmar con el representante de Meta el nombre exacto de `partner_agent`; no usar un nombre inventado.
4. Registrar cada mapeo WABA/Phone Number ID → dataset en `META_CONVERSIONS_DATASETS_JSON` dentro de Vercel, nunca en el frontend.
5. Mantener `META_CONVERSIONS_ENABLED=false` y usar temporalmente `META_CONVERSIONS_TEST_EVENT_CODE` para validar `Purchase` en “Test Events”.
6. Confirmar en Events Manager que llegan `event_id`, `action_source=business_messaging`, `messaging_channel=whatsapp`, WABA ID, `ctwa_clid`, valor y moneda, y revisar Diagnostics/Event Match Quality.
7. Quitar el código de prueba y activar el feature flag solo después de aprobar una compra controlada y verificar que la campaña elegida admite optimización con ese dataset/evento.

## Seguridad Firestore verificada

Las reglas desplegadas del proyecto `crmsistem-d3009` no incluyen reglas para `metaConversionEvents`, `crmOpportunityAttributionEvidence` ni `crmSaleConfirmations`; por el modelo default-deny, el cliente no puede acceder a ellas. Sí existe un riesgo previo: `conversations` permite escrituras amplias a usuarios autenticados. La integración mitiga ese riesgo usando exclusivamente las colecciones server-only como evidencia para `Purchase`, pero conviene endurecer los campos editables de `conversations` en un cambio separado y probado para no romper el CRM existente.

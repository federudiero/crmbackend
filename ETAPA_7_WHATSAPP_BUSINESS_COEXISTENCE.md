# Etapa 7 — WhatsApp Business App Coexistence

## Alcance implementado

La integración reutiliza `POST /api/crmManagement` y el webhook existente `api/waWebhook.js`. Un vendedor autenticado puede iniciar Embedded Signup, el backend intercambia el código, valida el WABA y el Phone Number ID mediante Graph API, confirma `is_on_biz_app=true` y `platform_type=CLOUD_API`, suscribe la aplicación y guarda la asociación.

El CRM no envía mensajes desde números individuales. El runtime del chatbot recibe únicamente eventos de `CRM_CENTRAL_PHONE_ID`. Para números individuales se conservan metadatos de actividad y métricas; no se almacena el cuerpo de mensajes ni se importa automáticamente el historial.

## Variables de entorno

Obligatorias en backend:

- `META_APP_ID`: ID público de la aplicación Meta.
- `META_APP_SECRET`: secreto de la aplicación, solo servidor.
- `META_EMBEDDED_SIGNUP_CONFIG_ID`: configuración Facebook Login for Business creada para Embedded Signup.
- `META_GRAPH_API_VERSION`: versión vigente, por ejemplo `v27.0`.
- `META_WA_VERIFY_TOKEN`: token privado elegido para verificar el webhook.
- `CRM_CENTRAL_PHONE_ID`: Phone Number ID del número central; nunca puede vincularse como individual.
- `META_COEXISTENCE_PILOT_ENABLED=true`: habilita únicamente el alta de Coexistence. Mantener en `false` hasta completar la configuración externa y la prueba controlada.

El frontend solo requiere la variable ya existente `VITE_API_BASE`. `META_APP_SECRET`, tokens y credenciales Firebase no deben exponerse como variables `VITE_*`.

## Configuración requerida en Meta

1. Confirmar que la organización es **Tech Provider** o **Solution Partner**. Advanced Access por sí solo no confirma elegibilidad para Coexistence.
2. Usar Embedded Signup v4 o posterior. Para la implementación actual, conservar `featureType=whatsapp_business_app_onboarding` y `sessionInfoVersion=3` en la configuración.
3. En Facebook Login for Business habilitar Client OAuth Login, Web OAuth Login, HTTPS, Embedded Browser OAuth Login, Strict Mode y Login with JavaScript SDK.
4. Agregar cada dominio HTTPS del CRM en **Allowed domains** y **Valid OAuth redirect URIs**. `localhost` no permite validar el circuito real si Meta exige HTTPS; usar un dominio de prueba HTTPS autorizado.
5. Crear la configuración de Embedded Signup con los activos y permisos mínimos necesarios para administrar la cuenta y el número de WhatsApp.
6. Configurar el callback público del webhook y verificarlo con `META_WA_VERIFY_TOKEN`.
7. Suscribir como mínimo los campos `account_update`, `messages`, `smb_message_echoes`, `history` y `smb_app_state_sync`. El código procesa los dos últimos solo como estado/progreso y descarta contenido.
8. Confirmar que la WhatsApp Business App del vendedor es una versión compatible y que el número cumple las condiciones de elegibilidad de Meta.

Documentación oficial:

- https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation
- https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users
- https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/account_update
- https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_message_echoes
- https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/history

## Acciones de API reutilizadas

Todas exigen Firebase ID token y pasan por la autorización existente de `/api/crmManagement`:

- `coexistence_session_create`: vendedor; crea sesión efímera de cinco minutos, rate limit de diez segundos y guarda solo el hash del nonce.
- `coexistence_complete`: vendedor; consume la sesión una sola vez, intercambia el código exclusivamente en backend, valida elegibilidad/propiedad y registra la conexión.
- `coexistence_status`: vendedor ve solo sus conexiones; administrador puede consultar todas.
- `coexistence_disconnect_request`: vendedor; marca la solicitud, pero no simula una baja externa.
- `coexistence_config`: se conserva por compatibilidad, aunque el frontend nuevo utiliza la creación de sesión.

## Modelo Firestore

### `wabaNumbers/{phoneNumberId}`

Se reutiliza la colección existente. Campos relevantes: `ownerUid`, `owner`, `wabaId`, `businessId`, `displayPhoneNumber`, `verifiedName`, `mode=coexistence`, `status`, `active`, `isOnBizApp`, `platformType`, `lastWebhookAt`, `lastEventAt`, `lastEventType`, `sync`, `privacy` y `chatbotEligible=false`.

La desconexión no elimina este documento ni cambia su titularidad.

### `coexistenceSessions/{hash(uid)}`

Sesión server-side efímera. Guarda hash del identificador público, actor, expiración y estado. No guarda códigos OAuth ni access tokens. El campo `expiresAt` permite configurar una política TTL de Firestore sobre esta colección.

### `gestionEventos/{eventId}`

Auditoría de conexión, solicitud de desconexión y ciclo de vida. Los IDs de webhooks son determinísticos para tolerar reintentos. No se guarda el payload bruto ni contenido de mensajes.

### `crmContactIdentities/{hash(phoneId:bsuid)}`

Mapeo mínimo entre el hash de `phoneId:BSUID` y un teléfono previamente verificado. No conserva el BSUID en claro y define `expiresAt` a 180 días para una política TTL de Firestore. Permite atribuir un `smb_message_echoes` cuando Meta omite el teléfono. Si no existe una resolución confiable, el evento queda como no identificable y no se presenta como respuesta comercial confirmada.

Configurar TTL administrado por Firestore para `coexistenceSessions.expiresAt` y `crmContactIdentities.expiresAt` antes de producción. No aplicar TTL a `wabaNumbers`, oportunidades ni auditoría comercial, porque deben conservar asociación e historia.

## Conexión del primer vendedor

1. Mantener chatbot y envíos automáticos desactivados.
2. Verificar variables y suscripciones en un entorno HTTPS de prueba.
3. Habilitar `META_COEXISTENCE_PILOT_ENABLED=true` solo en ese entorno.
4. Iniciar sesión con un único vendedor autorizado.
5. Abrir **Mi WhatsApp Business**, aceptar los avisos y completar **Conectar WhatsApp Business**.
6. Confirmar en UI el número, nombre, estado `connected` y fecha de vinculación.
7. Verificar en Firestore que el documento no contiene tokens ni contenido.
8. Enviar una consulta controlada al número y responder desde WhatsApp Business.
9. Confirmar que llegan `messages` y `smb_message_echoes`, que las métricas son idempotentes y que el chatbot central no se inicia.
10. Verificar en el panel administrativo el último evento y la separación del número central.

No afirmar operación productiva hasta completar esta prueba con un número real elegible.

## Desconexión

La API de deregistro no es válida para Coexistence. La UI marca `disconnect_pending` y muestra el paso oficial: en WhatsApp Business abrir **Configuración > Cuenta > Plataforma para empresas > Desconectar cuenta**. La baja real se confirma cuando Meta entrega `account_update` con `PARTNER_REMOVED`; entonces el backend marca `disconnected` y conserva asociación, auditoría y estadísticas.

## Errores frecuentes

- `META_CONFIGURATION_MISSING`: falta una variable o el ID no tiene formato válido.
- `META_CODE_REJECTED`: código vencido/inválido; iniciar un flujo nuevo. El código de Meta es de vida muy corta.
- `PHONE_NOT_IN_WABA`: IDs manipulados o activo no compartido con la aplicación.
- `PHONE_NOT_ELIGIBLE`: Meta no devuelve `is_on_biz_app=true` y `platform_type=CLOUD_API`.
- `PHONE_ALREADY_LINKED`: el número conserva asociación con otro vendedor; no se libera automáticamente.
- `CENTRAL_NUMBER_FORBIDDEN`: se intentó conectar el número central como individual.
- `META_PERMISSION_REJECTED`: revisar permisos, Tech Provider/Solution Partner, activos compartidos y suscripción.
- Sin eventos: revisar firma `X-Hub-Signature-256`, suscripciones, callback y el Phone Number ID exacto.

## Rollback seguro

1. Cambiar `META_COEXISTENCE_PILOT_ENABLED=false` para impedir nuevas conexiones.
2. No borrar `wabaNumbers`, `gestionEventos`, oportunidades ni métricas.
3. Si un vendedor debe salir de Coexistence, completar la desconexión oficial desde WhatsApp Business y esperar `PARTNER_REMOVED`.
4. Revertir código solo mediante control de versiones; no modificar variables del número central, no activar envíos y no eliminar datos históricos.

## Limitaciones conocidas

- La integración no fue validada contra una cuenta Meta real ni un número elegible en esta etapa.
- Meta puede omitir teléfonos y entregar BSUID. Sin un mapeo previo verificable, el CRM no atribuye el evento a una oportunidad.
- No toda actividad de un número de uso mixto es necesariamente comercial. La UI y las métricas no afirman lo contrario.
- Historial y contactos no se solicitan automáticamente por privacidad. Si Meta entrega esos webhooks por una configuración externa, solo se registra progreso/estado; se descarta su contenido.
- El bundle frontend mantiene la advertencia heredada de tamaño aproximado de 1,4 MB; no bloquea la integración, pero conviene dividir módulos en una etapa futura.

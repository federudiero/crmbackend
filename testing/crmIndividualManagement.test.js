import test from "node:test";
import assert from "node:assert/strict";
import { updateCrmEconomics, crmInternals } from "../lib/crmManagement.js";
import { waStatisticsInternals } from "../lib/waStatisticsOnly.js";

test("solo el administrador puede registrar presupuesto o facturación", async () => {
  for (const kind of ["quote", "confirmed_revenue"]) {
    await assert.rejects(updateCrmEconomics({ isAdmin: false, uid: "seller" }, { kind, amount: 1000 }), e => e.statusCode === 403);
  }
});
test("la asignación solo confía en la asociación activa del WABA receptor", () => {
  const connection = { mode: "coexistence", status: "connected", active: true, wabaId: "111111111111111", webhookSubscription: { status: "subscribed" }, ownerUid: "seller", owner: "SELLER@example.com" };
  const phoneId = "222222222222222";
  const owner = waStatisticsInternals.individualOwner(connection, phoneId, connection.wabaId);
  assert.equal(owner.assignedToUid, "seller");
  assert.equal(owner.assignedToEmail, "seller@example.com");
  for (const invalid of [{active:false}, {status:"disconnected"}, {mode:"cloud_api"}, {ownerUid:""}, {webhookSubscription:{status:"pending"}}]) {
    assert.equal(waStatisticsInternals.individualOwner({...connection,...invalid}, phoneId, connection.wabaId), null);
  }
  assert.equal(waStatisticsInternals.individualOwner(connection, phoneId, "999999999999999"), null);
});
test("el teléfono alternativo exige coincidencia inequívoca de BSUID", () => {
  const value = { contacts:[{user_id:"Alice",wa_id:"5493511111111"}, {user_id:"Bob",wa_id:"5493512222222"}] };
  assert.equal(waStatisticsInternals.inboundPhone({from_user_id:"Bob"}, value), "+5493512222222");
  assert.equal(waStatisticsInternals.inboundPhone({from_user_id:"NoMatch"}, value), "");
  assert.equal(waStatisticsInternals.inboundPhone({from:"5493513333333",from_user_id:"Bob"}, value), "+5493513333333");
});
test("el vendedor tiene oportunidades independientes y no se convierte un segundo mensaje en recurrente", () => {
  const a = {id:"one", phone:"+5493511111111", assignedToUid:"seller", inboundMessageCount:5, crmQualification:"Calificado", sold:true};
  const b = {...a,id:"two",isReturningCustomer:true,crmQualification:"Sin calificar"};
  const c = {...a,id:"three",phone:"+5493512222222",sold:false};
  const [vendor] = crmInternals.buildVendorPerformance([a,b,c],[],[]);
  assert.equal(vendor.assigned,3);
  assert.equal(vendor.recurring,1);
  assert.equal(vendor.newContacts,2);
  assert.equal(vendor.sold,2);
  assert.equal(vendor.conversionRate,50);
});
test("ambos controles reconocen y revierten una venta sin calcular facturación", () => {
  const actor = {uid:"seller",email:"seller@example.com"};
  assert.equal(crmInternals.isCommercialSold({crmOutcome:"Vendido"}),true);
  assert.equal(crmInternals.isCommercialSold({gestionStatus:"vendido"}),true);
  const sold = crmInternals.saleStatePatch({},actor,true);
  assert.equal(sold.sold,true);
  assert.equal(sold.crmStage,"Venta cerrada");
  assert.equal(sold.crmOutcome,"Vendido");
  assert.ok(!Object.hasOwn(sold,"crmConfirmedRevenueAmount"));
  const reopened = crmInternals.saleStatePatch(sold,actor,false);
  assert.equal(reopened.sold,false);
  assert.equal(reopened.crmOutcome,"Activo");
  assert.equal(reopened.soldAt,null);
  assert.equal(reopened.crmStage,"");
});
test("el vendedor recibe ficha operativa sin importes ni eventos económicos", () => {
  const contact = {phone:"test",crmOutcome:"Vendido",crmQuoteAmount:500,crmConfirmedRevenueAt:"date",crmEconomicVersion:2,metaPurchaseConversion:{}};
  const events = [{type:"quote_updated"},{type:"confirmed_revenue_updated"},{type:"seller_response"}];
  assert.deepEqual(crmInternals.roleContactView({isAdmin:false},contact),{phone:"test",crmOutcome:"Vendido"});
  assert.deepEqual(crmInternals.roleEventView({isAdmin:false},events),[{type:"seller_response"}]);
  assert.equal(crmInternals.roleContactView({isAdmin:true},contact),contact);
});

test("las acciones reales de clasificación y estado sincronizan venta y reversión", async t => {
  const {db} = await import("../lib/firebaseAdmin.js");
  const {updateCrmStatus, updateCrmClassification} = await import("../lib/crmManagement.js");
  const env = {CRM_OPERATION_START_AT:"2026-01-01T00:00:00Z", META_CONVERSIONS_ENABLED:"false"};
  for (const [key,val] of Object.entries(env)) {
    const old = process.env[key]; process.env[key] = val;
    t.after(() => {if (old === undefined) delete process.env[key]; else process.env[key]=old;});
  }
  const actor = {uid:"seller", email:"seller@example.com", isAdmin:false};
  const record = {opportunityId:"opp_test",opportunityStartedAt:new Date("2026-12-11T20:00:00Z"),assignedToUid:actor.uid,gestionStatus:"nuevo",crmStage:"Nuevo",crmOutcome:"Activo",phone:"+5493511111111"};
  const mem = new Map([["conversations/test",record]]);
  let seq=0;
  function ref(key) {return {key,id:key.split("/").at(-1),async get(){const data=mem.get(key); return {ref:this,id:this.id,exists:mem.has(key),data:()=>data,get:field=>data?.[field]};}};}
  t.mock.method(db,"collection",name=>({doc:(id)=>ref(name+"/"+(id||"audit"+(++seq))), get:async()=>({docs:[]})}));
  t.mock.method(db,"runTransaction",async work=>{
    const writes=[];
    const result=await work({get:r=>r.get(),set:(r,value,opts)=>writes.push(()=>mem.set(r.key,opts?.merge?{...mem.get(r.key),...value}:value)),create:(r,value)=>writes.push(()=>mem.set(r.key,value))});
    writes.forEach(fn=>fn()); return result;
  });
  const conv=()=>mem.get("conversations/test");
  const confirmation=()=>[...mem.entries()].find(([key])=>key.startsWith("crmSaleConfirmations/"))?.[1];
  const result=await updateCrmClassification(actor,{conversationId:"test",crmQualification:"Calificado",crmOutcome:"Vendido",crmStage:"Nuevo"});
  assert.equal(result.ok,true);
  assert.equal(conv().gestionStatus,"vendido"); assert.equal(conv().crmStage,"Venta cerrada"); assert.equal(conv().sold,true);
  assert.equal(confirmation().saleByStatus,true); assert.equal(confirmation().saleByOutcome,true);
  await updateCrmStatus(actor,{conversationId:"test",status:"pendiente"});
  assert.equal(conv().sold,false); assert.equal(conv().crmOutcome,"Activo");
  assert.equal(confirmation().saleByStatus,false); assert.equal(confirmation().saleByOutcome,false);
  await updateCrmStatus(actor,{conversationId:"test",status:"vendido"});
  assert.equal(conv().crmOutcome,"Vendido"); assert.equal(conv().sold,true);
  await updateCrmClassification(actor,{conversationId:"test",crmQualification:"Calificado",crmOutcome:"Perdido",crmOutcomeReason:"Precio",crmStage:"Presupuesto enviado"});
  assert.equal(conv().sold,false); assert.equal(conv().crmOutcome,"Perdido"); assert.equal(conv().crmStage,"Presupuesto enviado");
  assert.equal(confirmation().saleByStatus,false); assert.equal(confirmation().saleByOutcome,false);
  assert.equal(conv().crmConfirmedRevenueAmount,undefined);
  await assert.rejects(updateCrmClassification({...actor,uid:"other",email:"other@example.com"},{conversationId:"test",crmOutcome:"Vendido"}),e=>e.statusCode===403);
});

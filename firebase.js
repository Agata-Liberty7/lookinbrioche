// ─── Firebase config ─────────────────────────────────────────────────────────
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.13.0/firebase-app.js";
import {
  getFirestore, doc, getDoc, setDoc, collection,
  getDocs, addDoc, updateDoc, deleteDoc, onSnapshot, query, orderBy,
  where, limit, increment, serverTimestamp, runTransaction
} from "https://www.gstatic.com/firebasejs/12.13.0/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyCIp_IwWv3GzIQVi0HySX_1LBiugtaXcf4",
  authDomain: "pirozhki-52681.firebaseapp.com",
  projectId: "pirozhki-52681",
  storageBucket: "pirozhki-52681.firebasestorage.app",
  messagingSenderId: "754207776913",
  appId: "1:754207776913:web:9567388234d15e217b1f30",
  measurementId: "G-45BMX96W0B"
};

const app = initializeApp(firebaseConfig);
const db  = getFirestore(app);

// ─── Helper: single doc ──────────────────────────────────────────────────────
async function getDocData(path) {
  const snap = await getDoc(doc(db, path));
  return snap.exists() ? snap.data() : null;
}

async function setDocData(path, data) {
  await setDoc(doc(db, path), data, { merge: true });
}

// ─── Settings ─────────────────────────────────────────────────────────────────
export async function fbGetSettings() {
  return await getDocData('config/settings');
}
// Only server-confirmed snapshots trigger Planning refreshes. The caller owns
// the subscriptions and defers rendering while a form or transaction is open.
export function fbListenPlanning(callback,onError) {
  const notify=snap=>{if(!snap.metadata.fromCache&&!snap.metadata.hasPendingWrites)callback();};
  const stops=[onSnapshot(doc(db,'config/settings'),{includeMetadataChanges:true},notify,onError),onSnapshot(query(collection(db,'orders'),orderBy('date','desc')),{includeMetadataChanges:true},notify,onError)];
  return ()=>stops.forEach(stop=>stop());
}
export async function fbSaveSettings(data) {
  // Inventory is written only through the transaction below.
  const {productionStock,prepCompletions,doughStockG,doughStockDate,productionCompletions,productionHolidays,productionCalendarRevision,fixedPlanGenerationRevision,...other}=data;
  await setDocData('config/settings', other);
}
export async function fbMutateProductionStock(mutate) {
  const ref=doc(db,'config/settings');
  return await runTransaction(db,async tx=>{
    const snap=await tx.get(ref);
    if(!snap.exists())throw new Error('Settings unavailable');
    const remote=snap.data();
    const changes=mutate(remote);
    if(!changes||!changes.productionStock)throw new Error('Invalid inventory change');
    for(const key of Object.keys(changes))if(!['productionStock','prepCompletions','doughStockG','doughStockDate'].includes(key))throw new Error('Invalid inventory field');
    tx.update(ref,changes);
    return {...remote,...changes};
  });
}

// ─── Catalog ──────────────────────────────────────────────────────────────────
export async function fbGetCatalog() {
  const snap = await getDocs(collection(db, 'catalog'));

  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => {
      const aOrder = Number(a.sortOrder);
      const bOrder = Number(b.sortOrder);

      const aHasOrder = Number.isFinite(aOrder);
      const bHasOrder = Number.isFinite(bOrder);

      if (aHasOrder && bHasOrder && aOrder !== bOrder) {
        return aOrder - bOrder;
      }

      if (aHasOrder !== bHasOrder) {
        return aHasOrder ? -1 : 1;
      }

      return String(a.id).localeCompare(String(b.id));
    });
}
export async function fbSaveProduct(product) {
  const { id, ...data } = product;
  if (id && typeof id === 'string' && id.length > 5) {
    await setDoc(doc(db, 'catalog', id), data, { merge: true });
    return id;
  } else {
    const ref = await addDoc(collection(db, 'catalog'), data);
    return ref.id;
  }
}
export async function fbDeleteProduct(id) {
  await deleteDoc(doc(db, 'catalog', String(id)));
}

// ─── Orders ───────────────────────────────────────────────────────────────────
export async function fbGetOrders() {
  const q = query(collection(db, 'orders'), orderBy('date', 'desc'));
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}
export async function fbAddOrder(order) {
  const { id, ...data } = order;
  const ref = await addDoc(collection(db, 'orders'), data);
  return ref.id;
}

// Compare calendar settings independent of Firestore map field order.
function fbCanonical(value) {
  if(Array.isArray(value))return value.map(fbCanonical);
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,fbCanonical(value[k])]));
  return value;
}
function fbSame(a,b){return JSON.stringify(fbCanonical(a))===JSON.stringify(fbCanonical(b));}
function fbSameCalendar(a,b) {
  return Number(a.productionCalendarRevision||0)===Number(b.productionCalendarRevision||0)&&fbSame(a.productionHolidays||{},b.productionHolidays||{})&&fbSame(a.productionWeek||{},b.productionWeek||{});
}
export async function fbSetProductionHoliday(date,closing,expected,moves,mode=null) {
  const ref=doc(db,'config/settings');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date<='2026-12-29'||!Array.isArray(moves)||moves.length>450)throw new Error('Invalid calendar change');
  return runTransaction(db,async tx=>{
    const snap=await tx.get(ref);
    if(!snap.exists())throw new Error('Settings unavailable');
    const remote=snap.data();
    if(!fbSameCalendar(remote,expected)||Number(remote.fixedPlanGenerationRevision||0)!==Number(expected.fixedPlanGenerationRevision||0))throw new Error('Calendar or fixed orders changed. Reload and retry.');
    if(remote.productionCompletions?.[date])throw new Error('Production already completed');
    const holidays={...(remote.productionHolidays||{})};
    if(mode!==null&&(closing||mode!=='oven'))throw new Error('Invalid open-day override');
    if((closing&&holidays[date]===true)||(!closing&&mode===null&&holidays[date]!==true))throw new Error('Calendar already changed');
    if(closing)holidays[date]=true;else if(mode!==null)holidays[date]=mode;else delete holidays[date];
    const updates=[];
    for(const move of moves){
      const orderRef=doc(db,'orders',String(move.id));
      const os=await tx.get(orderRef);
      if(!os.exists())throw new Error('Fixed order no longer exists');
      const order=os.data(), before=move.expected;
      if(order.fixedPlanKey!==before.fixedPlanKey||order.status!==before.status||!['new','confirmed'].includes(order.status)||order.invoiceNumber||order.invoiceId||order.invoicedAt||order.invoiceCreatedAt||!fbSame(order.delivery,before.delivery)||!fbSame(order.items,before.items)||!fbSame(order.fixedPlanCalendarTransfer??null,before.fixedPlanCalendarTransfer??null)||order.items?.some(i=>i.manualDispatchDate)||remote.productionCompletions?.[order.delivery?.date]||remote.productionCompletions?.[move.target]||holidays[move.target]===true)throw new Error('Fixed order changed. Review before retrying.');
      const patch={delivery:{...order.delivery,date:move.target},fixedPlanCalendarTransfer:move.target===move.origin?null:{origin:move.origin,target:move.target}};
      if(order.status==='confirmed'){patch.confirmationStatus='pending';patch.confirmationSentAt='';}
      updates.push([orderRef,patch]);
    }
    const changes={productionHolidays:holidays,productionCalendarRevision:Number(remote.productionCalendarRevision||0)+1};
    // All reads above; Firestore commits every move and the calendar together.
    for(const [orderRef,patch] of updates)tx.update(orderRef,patch);
    tx.update(ref,changes);
    return {...remote,...changes};
  });
}
export async function fbCreateOrderIfAbsent(id, order, expectedCalendar=null) {
  const orderId = String(id || '').trim();

  if (!orderId) {
    throw new Error('Order id required');
  }

  const ref = doc(db, 'orders', orderId);

  return await runTransaction(db, async transaction => {
    const snap = await transaction.get(ref);

    if (snap.exists()) {
      return {
        id: orderId,
        created: false
      };
    }

    const { id: ignoredId, ...data } = order || {};
    if(data.source==='fixed_plan'){
      const settingsRef=doc(db,'config/settings');
      const settingsSnap=await transaction.get(settingsRef);
      if(!settingsSnap.exists())throw new Error('Settings unavailable');
      const remote=settingsSnap.data();
      if(!expectedCalendar||!fbSameCalendar(remote,expectedCalendar)||remote.productionHolidays?.[data.delivery?.date]===true||remote.productionCompletions?.[data.delivery?.date])throw new Error('Calendar changed. Refresh fixed orders.');
      transaction.update(settingsRef,{fixedPlanGenerationRevision:Number(remote.fixedPlanGenerationRevision||0)+1});
    }
    transaction.set(ref, data);

    return {
      id: orderId,
      created: true
    };
  });
}

export async function fbUpdateOrder(id, data) {
  await updateDoc(doc(db, 'orders', String(id)), data);
}
// Dispatch changes order status only. Inventory belongs to production.
export async function fbCompleteDispatch(id, patch) {
  const ref=doc(db,'orders',String(id));
  return runTransaction(db,async tx=>{
    const snap=await tx.get(ref);
    if(!snap.exists())throw new Error('Order not found');
    const order=snap.data();
    if(order.status==='done')return {order,settings:null};
    tx.update(ref,patch);
    return {order:{...order,...patch},settings:null};
  });
}

export async function fbCompleteProduction(date, plan, consume, baseline=false, expectedCalendar=null) {
  const ref=doc(db,'config/settings');
  return runTransaction(db,async tx=>{
    const snap=await tx.get(ref);
    if(!snap.exists())throw new Error('Settings unavailable');
    const remote=snap.data(), completions=remote.productionCompletions||{};
    if(completions[date])return remote;
    if((expectedCalendar&&!fbSameCalendar(remote,expectedCalendar))||remote.productionHolidays?.[date]===true)throw new Error('Calendar changed. Reload before completion.');
    if(expectedCalendar&&(!fbSame(remote.doughBatchConfig||{},expectedCalendar.doughBatchConfig||{})||!fbSame(remote.doughShelfLifeHours||{},expectedCalendar.doughShelfLifeHours||{})))throw new Error('Dough settings changed. Reload before completion.');
    if(date<'2026-12-29'||baseline!==(date==='2026-12-29'))throw new Error('Invalid production accounting date');
    if(!baseline&&!completions['2026-12-29'])throw new Error('Close 29 December baseline first');
    const stamp=new Date().toISOString();
    const result=consume(remote,Date.parse(stamp));
    const changes={...result.changes,productionCompletions:{...completions,[date]:{
      completedAt:stamp,baseline,plan,consumed:result.consumed,shortfalls:result.shortfalls,inferredPrepared:result.inferredPrepared||[],inventoryWarnings:result.inventoryWarnings||[]
    }}};
    tx.update(ref,changes);
    return {...remote,...changes};
  });
}
export async function fbDeleteOrder(id) {
  await deleteDoc(doc(db, 'orders', String(id)));
}
export function fbListenOrders(callback) {
  const q = query(collection(db, 'orders'), orderBy('date', 'desc'));
  return onSnapshot(q, snap => {
    callback(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  });
}

// ─── Clients ──────────────────────────────────────────────────────────────────
export async function fbGetClients() {
  const snap = await getDocs(collection(db, 'clients'));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}
export async function fbSaveClient(client) {
  const { id, ...data } = client;
  if (id && typeof id === 'string' && id.length > 5) {
    await updateDoc(doc(db, 'clients', id), data);
    return id;
  } else {
    const ref = await addDoc(collection(db, 'clients'), data);
    return ref.id;
  }
}
export async function fbDeleteClient(id) {
  await deleteDoc(doc(db, 'clients', String(id)));
}

// ─── Production routes ────────────────────────────────────────────────────────
export async function fbGetProductionRoute(date) {
  const key = String(date || '').trim();
  if (!key) return null;

  const snap = await getDoc(
    doc(db, 'productionRoutes', key)
  );

  return snap.exists()
    ? { id: snap.id, ...snap.data() }
    : null;
}

export async function fbSaveProductionRoute(date, data) {
  const key = String(date || '').trim();

  if (!key) {
    throw new Error('Production route date is required');
  }

  await setDoc(
    doc(db, 'productionRoutes', key),
    {
      ...data,
      date: key,
      updatedAt: serverTimestamp()
    },
    { merge: true }
  );

  return key;
}
export async function fbFindClient(login, password) {
  const normalizedLogin = String(login || '').trim();
  if (!normalizedLogin || !password) return null;

  const clientsQuery = query(
    collection(db, 'clients'),
    where('login', '==', normalizedLogin),
    limit(1)
  );

  const snap = await getDocs(clientsQuery);
  if (snap.empty) return null;

  const clientDoc = snap.docs[0];
  const client = { id: clientDoc.id, ...clientDoc.data() };

  return client.password === password ? client : null;
}

export async function fbRecordClientLogin(clientId) {
  if (!clientId) return;
  await updateDoc(doc(db, 'clients', String(clientId)), {
    lastLoginAt: serverTimestamp(),
    loginCount: increment(1)
  });
}

export async function fbRecordClientVisit(clientId) {
  if (!clientId) return;
  await updateDoc(doc(db, 'clients', String(clientId)), {
    lastVisitAt: serverTimestamp(),
    visitCount: increment(1)
  });
}

/* Look-in Brioche - Planning Core, stage 1. Pure calculations only. */
(function (global) {
  'use strict';
  function itemKey(item) {
    const productId = String(item?.id || item?.productId || '').trim();
    const variantKey = String(item?.variantKey || 'standard').trim();
    return productId + '::' + variantKey;
  }
  function aggregateItems(items) {
    const map = new Map();
    (items || []).forEach(item => {
      const qty = Number(item?.qty || 0);
      if (!Number.isFinite(qty) || qty <= 0) return;
      const key = itemKey(item);
      const current = map.get(key);
      if (current) current.qty += qty;
      else map.set(key, { ...item, qty });
    });
    return [...map.values()];
  }
  function unitsFromItems(items) {
    return (items || []).reduce((sum, item) => {
      const qty = Number(item?.qty || 0);
      return sum + (Number.isFinite(qty) && qty > 0 ? qty : 0);
    }, 0);
  }
  function mergeFixedAndActualItems(fixedItems, actualItems) {
    const fixed = new Map(aggregateItems(fixedItems).map(item => [itemKey(item), item]));
    const actual = new Map(aggregateItems(actualItems).map(item => [itemKey(item), item]));
    const keys = new Set([...fixed.keys(), ...actual.keys()]);
    const result = [];
    keys.forEach(key => {
      const fixedItem = fixed.get(key);
      const actualItem = actual.get(key);
      if (fixedItem && actualItem) {
        result.push({ ...actualItem, qty: Math.max(Number(fixedItem.qty || 0), Number(actualItem.qty || 0)) });
      } else if (actualItem) result.push({ ...actualItem });
      else if (fixedItem) result.push({ ...fixedItem });
    });
    return result;
  }
  function qtyWithSpare(qty, spareQty, baseQty) {
    const value = Number(qty || 0);
    if (!Number.isFinite(value) || value <= 0) return 0;
    const spare = Number(spareQty || 0);
    const base = Number(baseQty || 0);
    if (!Number.isFinite(spare) || spare <= 0 || !Number.isFinite(base) || base <= 0) return value;
    return value + Math.ceil(value / base) * spare;
  }
  /* Prep V1.1: read-only projection, all times are explicit epoch milliseconds. */
  function buildPrepProjection({now, demands, lots, batchFor, reserveGrams=0}) {
    if (!Number.isFinite(now)) throw new Error('Invalid projection time');
    const pool = new Map(), grouped = new Map(), rows = [];
    const keyOf = x => JSON.stringify([x.kind, x.key]);
    for (const lot of lots || []) {
      if (!Number.isFinite(lot.grams) || lot.grams <= 0 ||
          !Number.isFinite(lot.preparedAt) || !Number.isFinite(lot.expiresAt) ||
          lot.preparedAt > now || lot.expiresAt <= now || lot.expiresAt <= lot.preparedAt) continue;
      const key = keyOf(lot);
      if (!pool.has(key)) pool.set(key, []);
      pool.get(key).push({...lot, projected:false});
    }
    for (const d of demands || []) {
      if (!['dough','filling'].includes(d.kind) || !d.key ||
          !Number.isFinite(d.grams) || d.grams <= 0 ||
          !Number.isFinite(d.useAt) || d.useAt < now) throw new Error('Invalid Prep demand');
      const k = JSON.stringify([d.kind,d.key,d.useAt]);
      const old = grouped.get(k);
      if (old) {
        if (old.prepAt !== d.prepAt || old.lifeHours !== d.lifeHours) throw new Error('Conflicting Prep configuration: '+d.key);
        old.grams += d.grams;
      } else grouped.set(k,{...d});
    }
    const ordered=[...grouped.values()].sort((a,b)=>a.useAt-b.useAt);
    for (const d of ordered) {
      const k = keyOf(d);
      if (!pool.has(k)) pool.set(k,[]);
      const available = pool.get(k);
      const eligible = available.filter(x=>x.grams>0 && x.preparedAt<=d.useAt && x.expiresAt>d.useAt)
        .sort((a,b)=>a.expiresAt-b.expiresAt);
      const stock = eligible.reduce((n,x)=>n+x.grams,0);
      let remaining=d.grams, actualUsed=0, projectedUsed=0;
      for (const lot of eligible) {
        const used=Math.min(remaining,lot.grams);
        lot.grams-=used; remaining-=used;
        if(lot.projected) projectedUsed+=used; else actualUsed+=used;
      }
      const deficit=remaining;
      // Reserve is retained in the pool, never treated as consumption.
      const next=d.kind==='dough'&&d.key==='brioche'?ordered.find(x=>x.kind===d.kind&&x.key===d.key&&x.useAt>d.useAt):null;
      const newExpiry=d.prepAt+d.lifeHours*3600000;
      const reserveTarget=next&&Number.isFinite(newExpiry)&&newExpiry>next.useAt?Math.max(0,Number(reserveGrams)||0):0;
      const retained=next?available.filter(x=>x.grams>0&&x.preparedAt<=d.useAt&&x.expiresAt>next.useAt).reduce((n,x)=>n+x.grams,0):0;
      const reserveDeficit=Math.max(0,reserveTarget-retained);
      const requiredMake=deficit+reserveDeficit;
      let make=0,batches=[],issue=null;
      if(requiredMake>0) {
        if(!Number.isFinite(d.prepAt)) issue='no-prep';
        else if(d.prepAt<now) issue='prep-overdue';
        else if(d.prepAt>d.useAt) issue='prep-after-use';
        else if(!Number.isFinite(d.lifeHours)||d.lifeHours<=0) issue='shelf-life-unknown';
        else if(d.prepAt+d.lifeHours*3600000<=d.useAt) issue='expires-before-use';
        else {
          const plan=batchFor ? batchFor(d,requiredMake) : {total:Math.ceil(requiredMake),batches:[]};
          if(!plan||!Number.isFinite(plan.total)||plan.total<requiredMake) throw new Error('Invalid batch plan');
          make=plan.total; batches=plan.batches||[];
          if(make>deficit) available.push({grams:make-deficit,preparedAt:d.prepAt,expiresAt:d.prepAt+d.lifeHours*3600000,projected:true});
        }
      }
      rows.push({...d,required:d.grams,stock,actualUsed,projectedUsed,deficit,reserveTarget,reserveDeficit,make,batches,issue,uncovered:make?0:deficit});
    }
    return rows;
  }

  /* Prep V3: dynamic production horizon. */
  function buildProductionHorizon({
    today, minutes, dayConfig, days
  }) {
    function addDays(day, offset) {
      const d = new Date(day + 'T12:00:00Z');
      d.setUTCDate(d.getUTCDate() + offset);
      return d.toISOString().slice(0, 10);
    }
    const dates=[];
    const explicit=days===1||days===2;
    for(let i=explicit?0:minutes<600?0:1;i<35&&dates.length<(explicit?days:3);i++){
      const day=addDays(today,i), config=dayConfig(day);
      if(config&&['oven','fry','frying','mixed'].includes(config.mode))dates.push(day);
    }
    return explicit?dates:dates.slice(0,dates.length>=2&&addDays(dates[0],1)!==dates[1]?3:2);
  }

  /* Additional demand, never a production order. */
  function forecastAdditionalItems({
    historyDays,
    knownItems,
    minSamples = 4
  }) {
    const days = Array.isArray(historyDays)
      ? historyDays : [];

    if (days.length < minSamples) {
      return {
        sufficient: false,
        samples: days.length,
        items: []
      };
    }

    const totals = new Map();

    for (const day of days) {
      for (const item of aggregateItems(day.items || [])) {
        const key = itemKey(item);
        const old = totals.get(key);

        if (old) old.qty += item.qty;
        else totals.set(key, {...item});
      }
    }

    const known = new Map(
      aggregateItems(knownItems || [])
        .map(item => [itemKey(item), item.qty])
    );

    const items = [];

    for (const [key, item] of totals) {
      const expected = Math.round(item.qty / days.length);
      const committed = known.get(key) || 0;
      const qty = Math.max(0, expected - committed);

      if (qty > 0) {
        items.push({
          ...item,
          qty,
          expectedQty: expected,
          knownQty: committed
        });
      }
    }

    return {
      sufficient: true,
      samples: days.length,
      items
    };
  }

  /* Weighted additional demand by client, SKU and weekday. */
  function forecastWeightedItems({
    history, known, activeSkuKeys, activeClientIds,
    today, targetDate, historyStart, minSamples = 4
  }) {
    const DAY = 86400000;
    function stamp(day) {
      const n = Date.parse(day + 'T00:00:00Z');
      if (!Number.isFinite(n) ||
          new Date(n).toISOString().slice(0, 10) !== day) {
        throw new Error('Invalid forecast date: ' + day);
      }
      return n;
    }
    const now = stamp(today);
    const target = stamp(targetDate);
    const start = stamp(historyStart);
    if (target < now || start > now) throw new Error('Invalid forecast period');
    const weekday = new Date(target).getUTCDay();
    const activeSkus = new Set(activeSkuKeys);
    const activeClients = new Set(activeClientIds.map(String));
    const firstClient = new Map(), firstSku = new Map();
    const pairs = new Map(), committed = new Map();
    const anonymous = new Map();
    const pairKey = (client, sku) => JSON.stringify([client, sku]);
    function earliest(map, key, date) {
      map.set(key, Math.min(map.get(key) ?? Infinity, date));
    }
    for (const row of history || []) {
      const date = stamp(row.date);
      if (date >= now) continue;
      const client = String(row.clientId || '');
      for (const item of aggregateItems(row.items || [])) {
        const sku = itemKey(item);
        if (!String(item.id || item.productId || '').trim()) continue;
        earliest(firstSku, sku, date);
        if (!client) continue;
        earliest(firstClient, client, date);
        if (!activeClients.has(client) || !activeSkus.has(sku)) continue;
        const key = pairKey(client, sku);
        if (!pairs.has(key)) pairs.set(key, {client, sku, item, days: new Map()});
        const days = pairs.get(key).days;
        days.set(date, (days.get(date) || 0) + item.qty);
      }
    }
    for (const row of known || []) {
      const client = String(row.clientId || '');
      for (const item of aggregateItems(row.items || [])) {
        const sku = itemKey(item);
        const map = client ? committed : anonymous;
        const key = client ? pairKey(client, sku) : sku;
        map.set(key, (map.get(key) || 0) + item.qty);
      }
    }
    const details = [], items = [];
    for (const [key, p] of pairs) {
      const from = Math.max(start, firstClient.get(p.client), firstSku.get(p.sku));
      let samples = 0, weightSum = 0, sum = 0;
      for (let d = now - DAY; d >= from; d -= DAY) {
        if (new Date(d).getUTCDay() !== weekday) continue;
        const age = (now - d) / DAY;
        const weight = age <= 28 ? 3 : age <= 56 ? 2 : 1;
        sum += (p.days.get(d) || 0) * weight;
        weightSum += weight;
        samples++;
      }
      const sufficient = samples >= minSamples;
      const expectedQty = sufficient ? Math.round(sum / weightSum) : null;
      const knownQty = committed.get(key) || 0;
      const qty = sufficient ? Math.max(0, expectedQty - knownQty) : 0;
      const detail = {
        clientId: p.client, sku: p.sku, samples, sufficient,
        expectedQty, knownQty, qty
      };
      details.push(detail);
      if (qty > 0) items.push({
        id: String(p.item.id || p.item.productId),
        variantKey: String(p.item.variantKey || 'standard'),
        clientId: p.client, qty
      });
    }
    // Unidentified known orders reduce the remaining forecast conservatively.
    for (const item of items) {
      const sku = itemKey(item);
      const used = Math.min(item.qty, anonymous.get(sku) || 0);
      item.qty -= used;
      const detail = details.find(d => d.clientId === item.clientId && d.sku === sku);
      detail.anonymousOffset = used;
      detail.qty = item.qty;
      anonymous.set(sku, (anonymous.get(sku) || 0) - used);
    }
    return {items: items.filter(item => item.qty > 0), details};
  }

  /* Prep V4: actual FEFO allocation, no virtual stock or fixed reserve. */
  // One preparation policy for all ingredients; only the batch constraint differs.
  const DEFAULT_DOUGH_BATCHES = {brioche:[1250,1680,2100,2510],levadura:{min:1300,max:2300}};
  function normalizeDoughBatches(config={}) {
    const valid=n=>Number.isSafeInteger(n)&&n>=1&&n<=100000;
    const fixed=config.brioche??DEFAULT_DOUGH_BATCHES.brioche;
    const range=config.levadura??DEFAULT_DOUGH_BATCHES.levadura;
    if(!Array.isArray(fixed)||!fixed.length||fixed.length>20||!fixed.every(valid)||!valid(range?.min)||!valid(range?.max)||range.min>range.max)throw new Error('Invalid dough batch settings');
    return {brioche:[...new Set(fixed)].sort((a,b)=>a-b),levadura:{min:range.min,max:range.max}};
  }
  function planPreparation(kind,key,grams,config={}) {
    if(!Number.isFinite(grams)||grams<0)throw new Error('Invalid preparation demand');
    // Norms can be fractional. Round only the preparation amount up to whole grams.
    const required=Math.ceil(grams-1e-8);
    if(required<=0)return {total:0,batches:[]};
    if(kind==='filling')return {total:required,batches:[]};
    if(kind!=='dough')throw new Error('Unknown ingredient kind');
    const settings=normalizeDoughBatches(config);
    if(key==='levadura'){
      const {min,max}=settings.levadura, count=Math.ceil(required/max);
      if(count>10000)throw new Error('Too many dough batches');
      const total=Math.max(required,count*min), base=Math.floor(total/count), remainder=total%count;
      return {total,batches:Array.from({length:count},(_,i)=>base+(i<remainder?1:0))};
    }
    if(key!=='brioche')throw new Error('Unknown dough type');
    const weights=settings.brioche, max=weights[weights.length-1], count=Math.ceil(required/max);
    if(count>10000)throw new Error('Too many dough batches');
    // Fewest batches first. Starting from all maximum batches, find the largest
    // reachable reduction that still covers demand, using at most count changes.
    const slack=count*max-required, steps=weights.slice(0,-1).map(w=>max-w);
    const coins=new Int32Array(slack+1).fill(count+1), previous=new Int32Array(slack+1);
    coins[0]=0;
    for(let i=1;i<=slack;i++)for(const step of steps){
      if(step<=i&&coins[i-step]+1<coins[i]){coins[i]=coins[i-step]+1;previous[i]=step;}
    }
    let reduction=slack;
    while(coins[reduction]>count)reduction--;
    const total=count*max-reduction, batches=[];
    while(reduction>0){const step=previous[reduction];batches.push(max-step);reduction-=step;}
    while(batches.length<count)batches.push(max);
    return {total,batches:batches.sort((a,b)=>a-b)};
  }

  function buildTodayPrep({now,today,workingToday=true,ingredients,demands,lots,doughBatches={}}) {
    const hour=3600000, keyOf=x=>JSON.stringify([x.kind,x.key]);
    return ingredients.map(ingredient=>{
      const key=keyOf(ingredient);
      const pool=lots.filter(x=>keyOf(x)===key&&Number.isFinite(x.grams)&&x.grams>0&&Number.isFinite(x.preparedAt)&&x.preparedAt<=now&&Number.isFinite(x.expiresAt)&&x.expiresAt>now&&x.expiresAt>x.preparedAt).map(x=>({...x,projected:false}));
      const days=new Map();
      const ordered=demands.filter(x=>keyOf(x)===key).sort((a,b)=>a.useAt-b.useAt||Number(a.source==='forecast')-Number(b.source==='forecast'));
      for(const d of ordered){if(!days.has(d.date))days.set(d.date,[]);days.get(d.date).push(d);}
      const detail=[];
      for(const [date,entries] of days){
        const useAt=entries[0].useAt;
        const eligible=pool.filter(l=>l.grams>0&&l.preparedAt<=useAt&&l.expiresAt>useAt).sort((a,b)=>a.expiresAt-b.expiresAt);
        const row={date,useAt,orders:0,forecast:0,stock:0,actualStock:0,availableStock:eligible.filter(l=>!l.projected).reduce((n,l)=>n+l.grams,0),projectedStock:eligible.filter(l=>l.projected).reduce((n,l)=>n+l.grams,0),prep:0,later:0,add:0,minimum:0,issues:[],allocations:[],batches:[],laterBatches:[],addBatches:[]};
        for(const d of entries){
          row[d.source]+=d.grams;
          let need=d.grams;
          for(const lot of eligible){
            if(lot.grams<=0||lot.expiresAt<=d.useAt||lot.preparedAt>d.useAt)continue;
            const used=Math.min(need,lot.grams);if(!used)continue;
            lot.grams-=used;need-=used;row.stock+=used;if(!lot.projected)row.actualStock+=used;
            row.allocations.push({grams:used,expiresAt:lot.expiresAt,source:d.source,projected:lot.projected});
          }
          if(need<=1e-8)continue;
          if(d.source==='orders')row.minimum+=need;
          if(d.mode==='none'){row.add+=need;continue;}
          if(!['previous_workday','same_day_morning'].includes(d.mode)){row.issues.push('Prep mode not configured');row.later+=need;continue;}
          if(!(d.lifeHours>0)){row.issues.push('Shelf life not configured or conflicting');row.later+=need;continue;}
          const morning=Date.parse(d.date+'T06:00:00');
          if(!workingToday||(d.mode==='same_day_morning'&&d.date!==today)){row.later+=need;continue;}
          if(d.date===today&&now>=morning)row.issues.push('Production has already started');
          if(now+d.lifeHours*hour<=d.useAt){row.later+=need;row.issues.push('Prepare later: shelf life');continue;}
          row.prep+=need;
        }
        // Round each day's work, not the whole horizon. A planned surplus can
        // cover later requirements only while its estimated shelf life allows.
        for(const [field,batchField,offsetFields,preparedAt] of [
          ['prep','batches',['later','add'],now],
          ['later','laterBatches',['add'],useAt],
          ['add','addBatches',[],useAt]
        ]){
          const need=row[field];
          const plan=planPreparation(ingredient.kind,ingredient.key,need,doughBatches);
          row[field]=plan.total;row[batchField]=plan.batches;
          let extra=Math.max(0,plan.total-need);
          for(const other of offsetFields){const cover=Math.min(extra,row[other]);row[other]-=cover;extra-=cover;}
          if(extra>1e-8&&ingredient.lifeHours>0&&field!=='add'&&!(field==='later'&&row.issues.some(x=>x==='Prep mode not configured'||x==='Shelf life not configured or conflicting'))){
            const expiresAt=preparedAt+ingredient.lifeHours*hour;
            if(expiresAt>useAt)pool.push({grams:extra,preparedAt,expiresAt,projected:true});
          }
        }
        detail.push(row);
      }
      const sum=k=>detail.reduce((n,r)=>n+r[k],0);
      const last=detail[detail.length-1];
      const deficit=sum('orders')+sum('forecast')-sum('actualStock');
      const surplus=last?pool.filter(l=>!l.projected&&l.preparedAt<=last.useAt&&l.expiresAt>last.useAt).reduce((n,l)=>n+l.grams,0):0;
      return {...ingredient,days:detail,orders:sum('orders'),forecast:sum('forecast'),stock:sum('actualStock'),balance:deficit>1e-8?-deficit:surplus,prep:sum('prep'),later:sum('later'),add:sum('add'),minimum:detail[0]?.minimum||0};
    });
  }

  global.LookinPlanningCore = Object.freeze({
    itemKey, aggregateItems, unitsFromItems, mergeFixedAndActualItems, qtyWithSpare, buildPrepProjection,
    buildProductionHorizon, forecastAdditionalItems, forecastWeightedItems, buildTodayPrep, normalizeDoughBatches, planPreparation
  });
})(typeof window !== 'undefined' ? window : globalThis);

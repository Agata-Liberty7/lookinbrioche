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
  global.LookinPlanningCore = Object.freeze({
    itemKey, aggregateItems, unitsFromItems, mergeFixedAndActualItems, qtyWithSpare
  });
})(typeof window !== 'undefined' ? window : globalThis);

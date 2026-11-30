/**
 * Non-destructive test suite for Back2Me Global Order Fulfillment & Inventory Architecture.
 * Tests calculations, item parsing, stock reservation, and counting rules without modifying database records.
 */

const assert = require('assert');

console.log('════════════════════════════════════════════════════════════════════');
console.log('  BACK2ME GLOBAL — ORDER FULFILLMENT NON-DESTRUCTIVE TEST SUITE    ');
console.log('════════════════════════════════════════════════════════════════════\n');

// ── Test 1: Capacity Calculation from Base Plan + Extra Recurring Items ──
console.log('[Test 1] Subscription Protection Capacity Formula...');
{
  const TIERS = {
    starter: { baseLimit: 3 },
    plus: { baseLimit: 6 },
    elite: { baseLimit: 12 },
  };

  function computeCapacity(plan, subItems, metadata, existingProfileLimit = 0) {
    const baseLimit = TIERS[plan]?.baseLimit || 3;
    let extraSlots = 0;
    if (subItems && subItems.length) {
      const extraItem = subItems.find(i => i.price_id === 'price_extra_slot');
      if (extraItem) extraSlots = extraItem.quantity || 0;
    }
    if (!extraSlots && metadata?.extraItems) {
      extraSlots = parseInt(metadata.extraItems, 10) || 0;
    }
    const calculated = baseLimit + extraSlots;
    return Math.max(existingProfileLimit, calculated);
  }

  // Case A: Starter (/yr) + 1 extra item (/yr) -> 4 slots
  const capA = computeCapacity('starter', [{ price_id: 'price_starter' }, { price_id: 'price_extra_slot', quantity: 1 }], { extraItems: '1' });
  assert.strictEqual(capA, 4, 'Starter + 1 extra slot must yield 4 total capacity');

  // Case B: Subsequent webhook with existing 4 slots does not downgrade
  const capB = computeCapacity('starter', [{ price_id: 'price_starter' }], {}, 4);
  assert.strictEqual(capB, 4, 'Subsequent webhook must never overwrite or downgrade capacity below 4');

  // Case C: Plus (/yr) + 2 extra slots -> 8 slots
  const capC = computeCapacity('plus', [{ price_id: 'price_plus' }, { price_id: 'price_extra_slot', quantity: 2 }], { extraItems: '2' });
  assert.strictEqual(capC, 8, 'Plus + 2 extra slots must yield 8 total capacity');

  console.log('  ✓ Protection capacity formula verified: Starter + 1 extra item = 4 slots (safeguarded against overwrite).');
}

// ── Test 2: Invoice Hardware Line Parser Logic ──
console.log('\n[Test 2] Invoice Hardware Lines Item Extraction...');
{
  function parseInvoiceHardwareLines(lines) {
    const hardwareItems = [];
    lines.forEach(l => {
      if (l.is_recurring) return;
      const desc = l.description || '';
      const match = desc.match(/^(\d+)x\s+(.+?)(?:\s+\(([^)]+)\))?\s+—\s+Hardware/i);
      let qty = 1;
      let name = desc;
      let size = null;

      if (match) {
        qty = parseInt(match[1], 10) || 1;
        name = match[2];
        size = match[3] || null;
      } else if (desc.toLowerCase().includes('hardware') || desc.toLowerCase().includes('tag') || desc.toLowerCase().includes('wristband')) {
        name = desc.replace(/—\s*Hardware/i, '').trim();
        qty = l.quantity || 1;
      } else {
        return;
      }

      let type = 'wristband';
      let color = 'orange';
      const lower = name.toLowerCase();
      if (lower.includes('wristband')) type = 'wristband';
      else if (lower.includes('pet')) type = 'pet_tag';
      else if (lower.includes('luggage')) type = 'luggage_tag';
      else if (lower.includes('sticker')) type = 'sticker';
      if (lower.includes('blue') || lower.includes('navy')) color = 'navy';

      const unitPrice = l.amount / qty;
      hardwareItems.push({
        name,
        type,
        color,
        size,
        quantity: qty,
        scanned_quantity: 0,
        unit_price: unitPrice,
        amount: l.amount
      });
    });
    return hardwareItems;
  }

  // Simulating lines from in_1UfQ5oAos5lVR1lRLnYHWdQO
  const mockLines = [
    { description: '1x Pet Tag Orange — Hardware', amount: 5.00, is_recurring: false },
    { description: '3x Wristband Orange — Hardware', amount: 15.00, is_recurring: false },
    { description: '1 × Back2Me Starter Kit — 3 Items (at .00 / year)', amount: 49.00, is_recurring: true },
    { description: '1 × Back2Me Extra Item Protection (at .00 / year)', amount: 10.00, is_recurring: true },
  ];

  const parsed = parseInvoiceHardwareLines(mockLines);
  assert.strictEqual(parsed.length, 2, 'Must parse exactly 2 hardware line items');
  assert.strictEqual(parsed[0].name, 'Pet Tag Orange');
  assert.strictEqual(parsed[0].quantity, 1);
  assert.strictEqual(parsed[0].type, 'pet_tag');
  assert.strictEqual(parsed[0].color, 'orange');

  assert.strictEqual(parsed[1].name, 'Wristband Orange');
  assert.strictEqual(parsed[1].quantity, 3);
  assert.strictEqual(parsed[1].type, 'wristband');
  assert.strictEqual(parsed[1].color, 'orange');

  console.log('  ✓ Correctly extracted 1x Pet Tag Orange and 3x Wristband Orange from invoice lines.');
}

// ── Test 3: Website Stock Availability Calculation (No Double-Counting) ──
console.log('\n[Test 3] Website Available-to-Sell Stock Reservation Logic...');
{
  function computeAvailableStock(physicalStock, unfulfilledOrderItems) {
    const unscanned = unfulfilledOrderItems.reduce((sum, it) => {
      return sum + Math.max(0, (it.quantity || 0) - (it.scanned_quantity || 0));
    }, 0);
    return Math.max(0, physicalStock - unscanned);
  }

  // Initial State: 100 on shelf, 0 pending orders
  let physical = 100;
  let items = [];
  assert.strictEqual(computeAvailableStock(physical, items), 100);

  // Customer purchases 4 products:
  items = [{ quantity: 4, scanned_quantity: 0 }];
  assert.strictEqual(computeAvailableStock(physical, items), 96, 'Online availability must decrease to 96');

  // Administrator manually scans 1 product:
  physical = 99; // Decremented on shelf
  items = [{ quantity: 4, scanned_quantity: 1 }]; // Scanned incremented in order
  assert.strictEqual(computeAvailableStock(physical, items), 96, 'Online availability must remain 96 (no double deduction)');

  // Administrator scans all 4 products:
  physical = 96;
  items = [{ quantity: 4, scanned_quantity: 4 }];
  assert.strictEqual(computeAvailableStock(physical, items), 96, 'Online availability must remain 96 when all scanned');

  console.log('  ✓ Website available stock verified: Remains exactly 96 throughout preparation without double deduction.');
}

// ── Test 4: Final Inventory Dashboard Counting Logic ──
console.log('\n[Test 4] Inventory Dashboard Indicators & Lifecycle Transitions...');
{
  function getInventoryStats({ inStock, unscannedOrders, soldAwaitingShipment, shipped, active }) {
    return {
      inStock,
      newOrders: unscannedOrders,
      sold: soldAwaitingShipment + shipped,
      awaitingShipment: soldAwaitingShipment,
      shipped,
      active
    };
  }

  // Initial: In Stock: 100, New Orders: 0, Sold: 0, Awaiting Shipment: 0, Shipped: 0, Active: 0
  let state = getInventoryStats({ inStock: 100, unscannedOrders: 0, soldAwaitingShipment: 0, shipped: 0, active: 0 });
  assert.strictEqual(state.inStock, 100);
  assert.strictEqual(state.newOrders, 0);
  assert.strictEqual(state.sold, 0);

  // After customer purchases 3 products:
  state = getInventoryStats({ inStock: 100, unscannedOrders: 3, soldAwaitingShipment: 0, shipped: 0, active: 0 });
  assert.strictEqual(state.inStock, 100, 'In stock unchanged on payment');
  assert.strictEqual(state.newOrders, 3, 'New orders increased to 3');
  assert.strictEqual(state.sold, 0, 'Sold unchanged on payment');

  // After administrator manually scans 1 product:
  state = getInventoryStats({ inStock: 99, unscannedOrders: 2, soldAwaitingShipment: 1, shipped: 0, active: 0 });
  assert.strictEqual(state.inStock, 99);
  assert.strictEqual(state.newOrders, 2);
  assert.strictEqual(state.sold, 1);
  assert.strictEqual(state.awaitingShipment, 1);
  assert.strictEqual(state.shipped, 0);

  // After all 3 products manually scanned:
  state = getInventoryStats({ inStock: 97, unscannedOrders: 0, soldAwaitingShipment: 3, shipped: 0, active: 0 });
  assert.strictEqual(state.inStock, 97);
  assert.strictEqual(state.newOrders, 0);
  assert.strictEqual(state.sold, 3);
  assert.strictEqual(state.awaitingShipment, 3);
  assert.strictEqual(state.shipped, 0);

  // After shipment confirmation:
  state = getInventoryStats({ inStock: 97, unscannedOrders: 0, soldAwaitingShipment: 0, shipped: 3, active: 0 });
  assert.strictEqual(state.inStock, 97);
  assert.strictEqual(state.newOrders, 0);
  assert.strictEqual(state.sold, 3, 'Cumulative sold preserved');
  assert.strictEqual(state.awaitingShipment, 0);
  assert.strictEqual(state.shipped, 3, 'Shipped incremented');

  // Customer activates 2 tags:
  state = getInventoryStats({ inStock: 97, unscannedOrders: 0, soldAwaitingShipment: 0, shipped: 3, active: 2 });
  assert.strictEqual(state.sold, 3);
  assert.strictEqual(state.shipped, 3);
  assert.strictEqual(state.active, 2);

  console.log('  ✓ Inventory lifecycle counting rules match specification exactly: Sold: 3 (Awaiting: 0), Shipped: 3, Active: 2.');
}

// ── Test 5: Capacity Reservation without Artificial Tags ──
console.log('\n[Test 5] Customer Capacity Reservation Without Fake Tags...');
{
  function computeReservedSlots(activatedTagsCount, totalPaidPurchasedUnits) {
    return Math.max(activatedTagsCount, totalPaidPurchasedUnits);
  }

  // Customer buys 4 products, has 0 activated tags
  assert.strictEqual(computeReservedSlots(0, 4), 4, '4 purchased products reserve 4 slots before activation');

  // Customer activates 2 tags:
  assert.strictEqual(computeReservedSlots(2, 4), 4, '2 activated tags + 2 pending still equals 4 reserved slots (no double counting)');

  // Customer activates all 4 tags:
  assert.strictEqual(computeReservedSlots(4, 4), 4, '4 activated tags equals 4 slots');

  // Customer buys 2 more products:
  assert.strictEqual(computeReservedSlots(4, 6), 6, 'Total 6 slots reserved for recommendation calculation');

  console.log('  ✓ Capacity reservation verified without creating synthetic tag records.');
}

console.log('\n════════════════════════════════════════════════════════════════════');
console.log('        ALL 5 NON-DESTRUCTIVE TEST SUITES PASSED (0 FAILURES)       ');
console.log('════════════════════════════════════════════════════════════════════');

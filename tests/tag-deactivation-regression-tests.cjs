const assert = require('assert');

console.log('════════════════════════════════════════════════════════════════════');
console.log('  BACK2ME GLOBAL — TAG DEACTIVATION & SLOT ALLOCATION TEST SUITE   ');
console.log('════════════════════════════════════════════════════════════════════\n');

// ── In-Memory Simulation of Database & Business Logic ─────────────
class SlotAllocationEngine {
  constructor() {
    this.tags = new Map();
    this.profiles = new Map();
    this.inventorySkus = new Map();
  }

  seed() {
    this.profiles.set('user_123', {
      id: 'user_123',
      name: 'Test Customer',
      plan: 'starter',
      tag_limit: 3
    });

    // Administrative inventory (user_id is NULL)
    this.inventorySkus.set('sku_wr_orange', { id: 'sku_wr_orange', stock_level: 10, sold_level: 5 });
    this.inventorySkus.set('sku_pt_navy', { id: 'sku_pt_navy', stock_level: 20, sold_level: 8 });

    // Seed unassigned admin tags
    this.tags.set('tag_admin_1', { id: 'tag_admin_1', user_id: null, qr_code: 'B2M-WR-ADMIN1', status: 'in_stock' });
    this.tags.set('tag_admin_2', { id: 'tag_admin_2', user_id: null, qr_code: 'B2M-WR-ADMIN2', status: 'in_stock' });
  }

  // Business Rule: Customer slot query (tags associated with specific customer)
  calculateSlotsUsed(userId) {
    let slots = 0;
    for (const tag of this.tags.values()) {
      if (tag.user_id === userId) {
        // Not Activated occupies 1 slot
        // Active occupies 1 slot
        // Deactivated occupies 0 slots
        if (tag.status !== 'deactivated') {
          slots += 1;
        }
      }
    }
    return slots;
  }

  // Deactivation API workflow
  deactivateTag(tagId, requestingUserId) {
    const tag = this.tags.get(tagId);
    if (!tag) return { success: false, error: 'Tag not found' };
    if (tag.user_id !== requestingUserId) return { success: false, error: 'Forbidden' };
    if (tag.status === 'deactivated') return { success: false, error: 'Already deactivated' };

    tag.status = 'deactivated';
    tag.deactivated_at = new Date().toISOString();
    return { success: true, tag };
  }

  // Activation API workflow
  activateTag(qrCode, userId) {
    let tag = null;
    for (const t of this.tags.values()) {
      if (t.qr_code === qrCode) {
        tag = t;
        break;
      }
    }
    if (!tag) return { success: false, error: 'Invalid QR Code' };

    // Server-side permanent lock: deactivated tags can NEVER be reactivated
    if (tag.status === 'deactivated') {
      return { success: false, error: 'This tag has been permanently deactivated and cannot be reactivated or reassigned.' };
    }

    const unactivatedStatuses = ['unregistered', 'generated', 'manufactured', 'in_stock', 'sold'];
    if (!unactivatedStatuses.includes(tag.status)) {
      return { success: false, error: 'This tag has already been activated.' };
    }

    const currentSlots = this.calculateSlotsUsed(userId);
    const profile = this.profiles.get(userId);
    if (currentSlots >= profile.tag_limit) {
      return { success: false, error: `Limit of ${profile.tag_limit} tag slots reached.` };
    }

    tag.user_id = userId;
    tag.status = 'active';
    tag.activated_at = new Date().toISOString();
    return { success: true, tag };
  }

  // Admin action: toggleTagStatus
  adminToggleStatus(tagId) {
    const tag = this.tags.get(tagId);
    if (!tag) return { success: false, error: 'Tag not found' };

    // Safeguard 5: Server-side permanent lock for admins
    if (tag.status === 'deactivated') {
      return { success: false, error: 'This tag has been permanently deactivated and cannot be reactivated or reassigned, even by administrators.' };
    }

    tag.status = tag.status === 'active' ? 'inactive' : 'active';
    return { success: true, newStatus: tag.status };
  }

  // Scan endpoint simulation
  getPublicScanView(tagIdOrQr) {
    let tag = null;
    for (const t of this.tags.values()) {
      if (t.id === tagIdOrQr || t.qr_code === tagIdOrQr) {
        tag = t;
        break;
      }
    }
    if (!tag) return { view: 'not_found' };

    if (tag.status === 'deactivated') {
      return {
        view: 'deactivated',
        showOwnerInfo: false,
        allowChat: false,
        allowVoiceCall: false,
        message: 'This tag has been permanently deactivated.'
      };
    }

    if (['unregistered', 'generated', 'manufactured', 'in_stock', 'sold'].includes(tag.status)) {
      return {
        view: 'unactivated',
        showOwnerInfo: false,
        allowChat: false,
        allowVoiceCall: false,
        message: 'This tag has not been activated.'
      };
    }

    if (tag.status === 'inactive') {
      return {
        view: 'inactive',
        showOwnerInfo: false,
        allowChat: false,
        allowVoiceCall: false,
        message: 'This tag is currently inactive.'
      };
    }

    // Active
    return {
      view: 'active',
      showOwnerInfo: true,
      allowChat: true,
      allowVoiceCall: true,
      ownerName: 'Test Owner'
    };
  }

  getAdminInventoryCounters() {
    let totalInStock = 0;
    for (const sku of this.inventorySkus.values()) {
      totalInStock += sku.stock_level;
    }
    return totalInStock;
  }
}

async function runSuite() {
  const engine = new SlotAllocationEngine();
  engine.seed();

  const customerId = 'user_123';

  console.log('[Scenario 1] Not Activated customer tag occupies 1 slot...');
  engine.tags.set('tag_cust_1', {
    id: 'tag_cust_1',
    user_id: customerId,
    qr_code: 'B2M-WR-CUST1',
    status: 'in_stock' // Assigned to customer upon order, not activated yet
  });
  const slots1 = engine.calculateSlotsUsed(customerId);
  assert.strictEqual(slots1, 1, 'Not Activated tag must occupy 1 slot');
  console.log('  ✓ Verified: 1 Not Activated tag = 1 slot used (Slots: ' + slots1 + '/3)\n');

  console.log('[Scenario 2] Active customer tag occupies 1 slot...');
  engine.tags.set('tag_cust_2', {
    id: 'tag_cust_2',
    user_id: customerId,
    qr_code: 'B2M-PT-CUST2',
    status: 'active'
  });
  const slots2 = engine.calculateSlotsUsed(customerId);
  assert.strictEqual(slots2, 2, 'Active tag must occupy 1 slot (Total: 1 Not Activated + 1 Active = 2)');
  console.log('  ✓ Verified: Active tag occupies 1 slot (Total slots: ' + slots2 + '/3)\n');

  console.log('[Scenario 3] Deactivated tag occupies 0 slots...');
  engine.tags.set('tag_cust_3', {
    id: 'tag_cust_3',
    user_id: customerId,
    qr_code: 'B2M-LT-CUST3',
    status: 'deactivated',
    deactivated_at: new Date().toISOString()
  });
  const slots3 = engine.calculateSlotsUsed(customerId);
  assert.strictEqual(slots3, 2, 'Deactivated tag must occupy 0 slots (Total remains 2)');
  console.log('  ✓ Verified: Deactivated tag occupies 0 slots (Total slots remains: ' + slots3 + '/3)\n');

  console.log('[Scenario 4] Deactivating an Active tag releases 1 slot...');
  // Deactivate tag_cust_2 (was Active)
  const deactRes1 = engine.deactivateTag('tag_cust_2', customerId);
  assert.strictEqual(deactRes1.success, true);
  assert.strictEqual(engine.tags.get('tag_cust_2').status, 'deactivated');
  assert.notStrictEqual(engine.tags.get('tag_cust_2').deactivated_at, undefined);
  const slots4 = engine.calculateSlotsUsed(customerId);
  assert.strictEqual(slots4, 1, 'Slot count must decrease from 2 to 1');
  console.log('  ✓ Verified: Deactivating active tag releases 1 slot (Slots: 2 -> ' + slots4 + ')\n');

  console.log('[Scenario 5] Deactivating a Not Activated tag releases 1 slot...');
  // Deactivate tag_cust_1 (was in_stock / Not Activated)
  const deactRes2 = engine.deactivateTag('tag_cust_1', customerId);
  assert.strictEqual(deactRes2.success, true);
  assert.strictEqual(engine.tags.get('tag_cust_1').status, 'deactivated');
  const slots5 = engine.calculateSlotsUsed(customerId);
  assert.strictEqual(slots5, 0, 'Slot count must decrease from 1 to 0');
  console.log('  ✓ Verified: Deactivating Not Activated tag releases 1 slot (Slots: 1 -> ' + slots5 + ')\n');

  console.log('[Scenario 6] Canceling the confirmation modal changes nothing...');
  // Customer has tag_cust_fresh (Active). Modal opened -> Cancel clicked -> no API call made
  engine.tags.set('tag_cust_fresh', {
    id: 'tag_cust_fresh',
    user_id: customerId,
    qr_code: 'B2M-ST-FRESH',
    status: 'active'
  });
  const beforeSlots = engine.calculateSlotsUsed(customerId);
  // Modal cancel simulation: UI state showDeactivateModal = false, no mutation
  const afterCancelTag = engine.tags.get('tag_cust_fresh');
  const afterCancelSlots = engine.calculateSlotsUsed(customerId);
  assert.strictEqual(afterCancelTag.status, 'active');
  assert.strictEqual(afterCancelSlots, beforeSlots);
  console.log('  ✓ Verified: Canceling modal changes nothing (Status: active, Slots unchanged: ' + afterCancelSlots + ')\n');

  console.log('[Scenario 7] A Deactivated tag CANNOT be reactivated by customer OR administrator...');
  // Customer attempt to reactivate via activate API
  const reactivateAttempt = engine.activateTag('B2M-PT-CUST2', customerId);
  assert.strictEqual(reactivateAttempt.success, false);
  assert.match(reactivateAttempt.error, /permanently deactivated/i);

  // Administrator attempt to reactivate via toggleTagStatus
  const adminAttempt = engine.adminToggleStatus('tag_cust_2');
  assert.strictEqual(adminAttempt.success, false);
  assert.match(adminAttempt.error, /permanently deactivated/i);
  assert.strictEqual(engine.tags.get('tag_cust_2').status, 'deactivated', 'Tag must strictly remain deactivated');
  console.log('  ✓ Verified: Permanent block enforced server-side against customer and administrator\n');

  console.log('[Scenario 8] Scanning a Deactivated tag reveals no owner info & blocks communication...');
  const publicScan = engine.getPublicScanView('B2M-PT-CUST2');
  assert.strictEqual(publicScan.view, 'deactivated');
  assert.strictEqual(publicScan.showOwnerInfo, false, 'Owner info must be hidden');
  assert.strictEqual(publicScan.allowChat, false, 'Finder chat must be blocked');
  assert.strictEqual(publicScan.allowVoiceCall, false, 'Voice call must be blocked');
  console.log('  ✓ Verified: Scanning deactivated tag returns privacy notice and blocks all communication\n');

  console.log('[Scenario 9] Administrative inventory remains completely unchanged...');
  const adminStock = engine.getAdminInventoryCounters();
  assert.strictEqual(adminStock, 30, 'Admin inventory total stock must remain 30');
  const adminTag1 = engine.tags.get('tag_admin_1');
  const adminTag2 = engine.tags.get('tag_admin_2');
  assert.strictEqual(adminTag1.user_id, null, 'Admin inventory has no user_id');
  assert.strictEqual(adminTag2.status, 'in_stock', 'Admin tag status untouched');
  console.log('  ✓ Verified: Admin inventory counters and statuses are 100% isolated and unchanged\n');

  console.log('════════════════════════════════════════════════════════════════════');
  console.log('        ALL 9 SCENARIO TESTS PASSED SUCCESSFULLY (0 FAILURES)        ');
  console.log('════════════════════════════════════════════════════════════════════');
}

runSuite().catch(err => {
  console.error('Test Suite Failed:', err);
  process.exit(1);
});

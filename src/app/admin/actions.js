'use server';

import { createAdminClient, createClient } from '@/lib/supabase/server';
import { revalidatePath } from 'next/cache';
import { sendOrderShippedNotification } from '@/lib/email-service';

/**
 * Validates if the current caller is authorized to perform admin actions.
 * Returns { isAuthorized: true, profile: {...} } or throws.
 */
async function requireAdminAuth() {
  const supabaseAuth = await createClient();
  const { data: { user }, error: authError } = await supabaseAuth.auth.getUser();
  
  if (authError || !user) throw new Error('Unauthorized: No active session.');

  const { data: profile } = await supabaseAuth
    .from('profiles')
    .select('id, name, role')
    .eq('id', user.id)
    .single();

  if (!profile || !['admin', 'support'].includes(profile.role)) {
    throw new Error('Unauthorized: Insufficient privileges.');
  }

  return profile;
}

/**
 * Logs an administrative action to the audit ledger.
 */
async function logAudit(supabase, adminId, action, targetType, targetId, metadata = {}) {
  await supabase.from('admin_audit_logs').insert({
    admin_id: adminId,
    action,
    target_type: targetType,
    target_id: targetId,
    metadata
  });
}

/**
 * Mutates basic standard customer details (Role, Phone, Plan Status).
 */
export async function updateCustomerRecord(userId, formData) {
  const supabase = createAdminClient();
  
  try {
    const adminProfile = await requireAdminAuth();
    
    // Extract update fields
    const role = formData.get('role');
    const phone = formData.get('phone');
    const plan = formData.get('plan');
    const planStatus = formData.get('plan_status');

    const updates = {};
    if (role) updates.role = role;
    if (phone !== null) updates.phone = phone || null; // allow clearing
    if (plan) updates.plan = plan;
    if (planStatus) updates.plan_status = planStatus;

    if (Object.keys(updates).length === 0) return { error: 'No fields provided to update.' };

    // Capture previous state for delta logging
    const { data: previous } = await supabase.from('profiles').select('*').eq('id', userId).single();

    const { error } = await supabase
      .from('profiles')
      .update(updates)
      .eq('id', userId);

    if (error) throw error;

    await logAudit(supabase, adminProfile.id, 'UPDATE_CUSTOMER', 'user', userId, {
      previous_state: { role: previous.role, phone: previous.phone, plan: previous.plan, plan_status: previous.plan_status },
      updates
    });

    revalidatePath(`/admin/users/${userId}`);
    return { success: true };

  } catch (err) {
    console.error('updateCustomerRecord error:', err);
    return { error: err.message };
  }
}

/**
 * Immediately deactivates an assigned tag back to unassigned state.
 */
export async function toggleTagStatus(tagId, currentUserId) {
  const supabase = createAdminClient();
  
  try {
    const adminProfile = await requireAdminAuth();

    // Fetch the specific tag
    const { data: tag, error: fetchError } = await supabase.from('tags').select('*').eq('id', tagId).single();
    if (fetchError || !tag) throw new Error('Tag not found.');

    // Safeguard 5: Permanently block reactivation for Deactivated tags, including for administrators
    if (tag.status === 'deactivated') {
      throw new Error('This tag has been permanently deactivated and cannot be reactivated or reassigned, even by administrators.');
    }

    const isCurrentlyActive = tag.status === 'active';
    const newStatus = isCurrentlyActive ? 'inactive' : 'active';

    const { error } = await supabase
      .from('tags')
      .update({ status: newStatus })
      .eq('id', tagId);

    if (error) throw error;

    await logAudit(supabase, adminProfile.id, isCurrentlyActive ? 'DEACTIVATE_TAG' : 'REACTIVATE_TAG', 'tag', tagId, {
      previous_status: tag.status,
      new_status: newStatus
    });

    if (currentUserId) {
      revalidatePath(`/admin/users/${currentUserId}`);
    }
    revalidatePath(`/admin/tags`);
    return { success: true };

  } catch (err) {
    console.error('toggleTagStatus error:', err);
    return { error: err.message };
  }
}

/**
 * Toggles the support_flag for a profile.
 */
export async function toggleSupportFlag(userId, currentFlag) {
  const supabase = createAdminClient();
  
  try {
    const adminProfile = await requireAdminAuth();
    const newFlag = !currentFlag;

    const { error } = await supabase
      .from('profiles')
      .update({ support_flag: newFlag })
      .eq('id', userId);

    if (error) throw error;

    await logAudit(supabase, adminProfile.id, newFlag ? 'FLAGGED_FOR_SUPPORT' : 'UNFLAGGED_SUPPORT', 'user', userId, {
      previous_flag: currentFlag,
      new_flag: newFlag
    });

    revalidatePath(`/admin/users/${userId}`);
    revalidatePath(`/admin/billing`);
    return { success: true };

  } catch (err) {
    console.error('toggleSupportFlag error:', err);
    return { error: err.message };
  }
}

/**
 * Updates the internal support notes for a profile.
 */
export async function updateSupportNotes(userId, formData) {
  const supabase = createAdminClient();
  
  try {
    const adminProfile = await requireAdminAuth();
    const notes = formData.get('support_notes');

    const { data: previous } = await supabase.from('profiles').select('support_notes').eq('id', userId).single();

    const { error } = await supabase
      .from('profiles')
      .update({ support_notes: notes })
      .eq('id', userId);

    if (error) throw error;

    if (previous?.support_notes !== notes) {
      await logAudit(supabase, adminProfile.id, 'UPDATED_SUPPORT_NOTES', 'user', userId, {
        previous_notes: previous?.support_notes,
        new_notes: notes
      });
    }

    revalidatePath(`/admin/users/${userId}`);
    return { success: true };

  } catch (err) {
    console.error('updateSupportNotes error:', err);
    return { error: err.message };
  }
}

/**
 * Adjusts inventory stock for a SKU securely with a Ledger Entry.
 */
export async function adjustInventory(skuId, changeAmount, actionType, notes) {
  const supabase = createAdminClient();
  
  try {
    const adminProfile = await requireAdminAuth();
    const qtyChange = parseInt(changeAmount, 10);
    if (!qtyChange || isNaN(qtyChange)) throw new Error("Invalid quantity change");

    // 1. Get current stock
    const { data: sku, error: skuErr } = await supabase.from('inventory_skus').select('*').eq('id', skuId).single();
    if (skuErr) throw skuErr;

    const previousStock = sku.stock_level;
    const newStock = previousStock + qtyChange;
    const previousSold = sku.sold_level;
    
    // If action is sold_deduction, we increment total sold
    const newSold = actionType === 'sold_deduction' ? previousSold + Math.abs(qtyChange) : previousSold;

    // 2. Update SKU table
    const { error: updateErr } = await supabase.from('inventory_skus').update({
      stock_level: newStock,
      sold_level: newSold,
      updated_at: new Date().toISOString()
    }).eq('id', skuId);
    
    if (updateErr) throw updateErr;

    // 3. Write Ledger Entry
    const { error: ledgerErr } = await supabase.from('inventory_ledger').insert({
      sku_id: skuId,
      admin_id: adminProfile.id,
      action_type: actionType,
      qty_change: qtyChange,
      previous_stock: previousStock,
      new_stock: newStock,
      notes: notes || ''
    });

    if (ledgerErr) throw ledgerErr;

    // 4. Audit Log
    await logAudit(supabase, adminProfile.id, 'INVENTORY_ADJUSTMENT', 'inventory_skus', skuId, {
      sku_name: sku.name,
      action_type: actionType,
      qty_change: qtyChange,
      previous_stock: previousStock,
      new_stock: newStock,
      notes: notes
    });

    revalidatePath(`/admin/inventory`);
    return { success: true };

  } catch (err) {
    console.error('adjustInventory error:', err);
    return { error: err.message };
  }
}

/**
 * Generates bulk QR codes with guaranteed 100% global uniqueness against all historical tags.
 */
export async function generateQRTags(type, quantity) {
  const supabase = createAdminClient();
  
  try {
    const adminProfile = await requireAdminAuth();
    const count = parseInt(quantity, 10);
    if (!count || count <= 0 || count > 500) {
      throw new Error("Invalid quantity. Must be between 1 and 500.");
    }

    const validTypes = ['wristband', 'luggage_tag', 'pet_tag', 'sticker'];
    if (!validTypes.includes(type)) {
      throw new Error("Invalid tag type.");
    }

    // 1. Fetch all existing qr_codes from database to ensure no collision ever occurs against historical records
    const { data: existingTags, error: fetchError } = await supabase
      .from('tags')
      .select('qr_code');

    if (fetchError) throw fetchError;

    const existingCodeSet = new Set((existingTags || []).map(t => t.qr_code));

    const newTags = [];
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const numbers = '0123456789';

    let attempts = 0;
    const maxAttempts = count * 200;

    while (newTags.length < count && attempts < maxAttempts) {
      attempts++;
      const lPart = Array.from({length: 3}, () => letters[Math.floor(Math.random() * letters.length)]).join('');
      const nPart = Array.from({length: 3}, () => numbers[Math.floor(Math.random() * numbers.length)]).join('');
      const candidateCode = `B2M-${lPart}${nPart}`;

      // Guarantee code has NEVER been generated before in history or in current batch
      if (!existingCodeSet.has(candidateCode)) {
        existingCodeSet.add(candidateCode); // prevent duplicates within current run & future checks
        newTags.push({
          qr_code: candidateCode,
          type: type,
          status: 'unregistered'
        });
      }
    }

    if (newTags.length < count) {
      throw new Error("Unable to generate the requested quantity of unique codes. Try again.");
    }

    const { data: insertedTags, error } = await supabase
      .from('tags')
      .insert(newTags)
      .select('id, qr_code, type, status, created_at');

    if (error) throw error;

    await logAudit(supabase, adminProfile.id, 'BULK_GENERATE_TAGS', 'tags', null, {
      type: type,
      quantity: count,
      codes_count: insertedTags.length
    });

    revalidatePath(`/admin/tags`);
    revalidatePath(`/admin/qr-generator`);
    return { success: true, tags: insertedTags };

  } catch (err) {
    console.error('generateQRTags error:', err);
    return { error: err.message };
  }
}

/**
 * Fetches historical generated QR codes for administrative tracking.
 */
export async function getQRGeneratorHistory(limit = 2000) {
  const supabase = createAdminClient();
  
  try {
    await requireAdminAuth();
    const { data, error } = await supabase
      .from('tags')
      .select('id, qr_code, type, status, created_at, assigned_to')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) throw error;
    return { success: true, tags: data || [] };
  } catch (err) {
    console.error('getQRGeneratorHistory error:', err);
    return { error: err.message, tags: [] };
  }
}

/**
 * Bulk updates status for multiple tags (e.g. marking selected/all as 'manufactured', 'in_stock', 'sold').
 */
export async function updateTagStatusBulk(tagIds, newStatus, confirmReturnToStock = false) {
  const supabase = createAdminClient();

  try {
    const adminProfile = await requireAdminAuth();
    const validStatuses = ['generated', 'unregistered', 'manufactured', 'in_stock', 'sold', 'active'];
    if (!validStatuses.includes(newStatus)) {
      throw new Error(`Invalid status: ${newStatus}`);
    }

    if (!Array.isArray(tagIds) || tagIds.length === 0) {
      throw new Error("No tags selected.");
    }

    if (newStatus === 'in_stock' && !confirmReturnToStock) {
      const { data: affectedTags, error: checkErr } = await supabase
        .from('tags')
        .select('id, qr_code, status')
        .in('id', tagIds)
        .in('status', ['sold', 'shipped']);

      if (checkErr) throw checkErr;

      if (affectedTags && affectedTags.length > 0) {
        return {
          requiresConfirmation: true,
          affectedTags,
          message: 'This QR code has already been sold or shipped.'
        };
      }
    }

    const { data, error } = await supabase
      .from('tags')
      .update({ status: newStatus })
      .in('id', tagIds)
      .select('id, qr_code, status');

    if (error) throw error;

    await logAudit(supabase, adminProfile.id, 'BULK_UPDATE_TAG_STATUS', 'tags', null, {
      count: data.length,
      new_status: newStatus
    });

    revalidatePath('/admin/tags');
    revalidatePath('/admin/qr-generator');

    return { success: true, count: data.length, updated: data };
  } catch (err) {
    console.error('updateTagStatusBulk error:', err);
    let errorMsg = err.message;
    if (errorMsg.includes('tags_status_check') || errorMsg.includes('check constraint')) {
      errorMsg = "Database constraint error ('tags_status_check'). Please run the 1-line SQL query in Supabase SQL Editor to allow 'manufactured', 'in_stock', and 'sold' statuses.";
    }
    return { error: errorMsg };
  }
}

/**
 * Syncs all SKU stock_levels and sold_levels in inventory_skus based on actual tag status counts in `tags` table.
 */
export async function syncInventoryStockFromTags() {
  const supabase = createAdminClient();

  try {
    const { data: skus } = await supabase.from('inventory_skus').select('*');
    if (!skus) return;

    for (const sku of skus) {
      let inStockQuery = supabase
        .from('tags')
        .select('id', { count: 'exact', head: true })
        .eq('type', sku.type)
        .eq('color', sku.color)
        .eq('status', 'in_stock');

      if (sku.size) {
        inStockQuery = inStockQuery.eq('size', sku.size);
      } else {
        inStockQuery = inStockQuery.is('size', null);
      }
      const { count: inStockCount } = await inStockQuery;

      let soldQuery = supabase
        .from('tags')
        .select('id', { count: 'exact', head: true })
        .eq('type', sku.type)
        .eq('color', sku.color)
        .in('status', ['sold', 'shipped', 'active', 'deactivated']);

      if (sku.size) {
        soldQuery = soldQuery.eq('size', sku.size);
      } else {
        soldQuery = soldQuery.is('size', null);
      }
      const { count: soldCount } = await soldQuery;

      await supabase.from('inventory_skus').update({
        stock_level: inStockCount || 0,
        sold_level: soldCount || 0,
        updated_at: new Date().toISOString()
      }).eq('id', sku.id);
    }
  } catch (err) {
    console.error('syncInventoryStockFromTags error:', err);
  }
}

/**
 * Scans a single QR code or URL and updates its status (e.g. for fast scanner in_stock / sold checking).
 */
export async function scanAndUpdateTagStatus(scannedText, targetStatus, skuId = null, confirmReturnToStock = false) {
  const supabase = createAdminClient();

  try {
    const adminProfile = await requireAdminAuth();
    const validStatuses = ['generated', 'unregistered', 'manufactured', 'in_stock', 'sold', 'active'];
    if (!validStatuses.includes(targetStatus)) {
      throw new Error(`Invalid target status: ${targetStatus}`);
    }

    if (!scannedText || typeof scannedText !== 'string') {
      throw new Error("Invalid scanned text.");
    }

    let identifier = scannedText.trim();
    if (identifier.includes('/scan/')) {
      identifier = identifier.split('/scan/').pop().split('/')[0];
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);

    const query = supabase.from('tags').select('id, qr_code, type, color, size, status, assigned_to');
    const { data: tag, error: fetchErr } = isUuid
      ? await query.eq('id', identifier).maybeSingle()
      : await query.eq('qr_code', identifier).maybeSingle();

    if (fetchErr || !tag) {
      throw new Error(`Tag "${identifier}" not found in database.`);
    }

    if (tag.status === targetStatus) {
      const statusLabel = targetStatus === 'in_stock' ? 'In Stock' : targetStatus === 'sold' ? 'Sold' : targetStatus;
      throw new Error(`Code "${tag.qr_code}" already has status "${statusLabel}". Duplicate scan ignored.`);
    }

    if (targetStatus === 'sold' && tag.status === 'active') {
      throw new Error(`Code "${tag.qr_code}" has already been activated by the customer. Duplicate dispatch scan ignored.`);
    }

    if (targetStatus === 'in_stock' && (tag.status === 'sold' || tag.status === 'shipped') && !confirmReturnToStock) {
      return {
        requiresConfirmation: true,
        affectedTags: [{ id: tag.id, qr_code: tag.qr_code, status: tag.status }],
        message: 'This QR code has already been sold or shipped.'
      };
    }

    const previousStatus = tag.status;
    let updateFields = { status: targetStatus };
    let selectedSku = null;

    if (skuId) {
      const { data: skuData } = await supabase.from('inventory_skus').select('*').eq('id', skuId).single();
      if (skuData) {
        selectedSku = skuData;
        updateFields.type = skuData.type;
        updateFields.color = skuData.color;
        updateFields.size = skuData.size;
      }
    }

    const { data: updatedTag, error: updateErr } = await supabase
      .from('tags')
      .update(updateFields)
      .eq('id', tag.id)
      .select('id, qr_code, type, color, size, status, created_at')
      .single();

    if (updateErr) throw updateErr;

    // Write Ledger Log if SKU was selected
    if (selectedSku) {
      const isAdd = targetStatus === 'in_stock';
      const actionType = isAdd ? 'production_add' : 'sold_deduction';
      const qtyChange = isAdd ? 1 : -1;

      await supabase.from('inventory_ledger').insert({
        sku_id: selectedSku.id,
        admin_id: adminProfile.id,
        action_type: actionType,
        qty_change: qtyChange,
        previous_stock: selectedSku.stock_level,
        new_stock: Math.max(0, selectedSku.stock_level + qtyChange),
        notes: `Scanned tag ${updatedTag.qr_code} into status: ${targetStatus}`
      });
    }

    // Sync inventory stock levels automatically
    await syncInventoryStockFromTags();

    revalidatePath('/admin/tags');
    revalidatePath('/admin/qr-generator');
    revalidatePath('/admin/inventory');

    return {
      success: true,
      tag: updatedTag,
      previousStatus,
      sku: selectedSku
    };
  } catch (err) {
    console.error('scanAndUpdateTagStatus error:', err);
    let errorMsg = err.message;
    if (errorMsg.includes('tags_status_check') || errorMsg.includes('check constraint')) {
      errorMsg = "Database constraint error ('tags_status_check'). Please run the 1-line SQL query in Supabase SQL Editor to allow new statuses.";
    }
    return { error: errorMsg };
  }
}

/**
 * Fetches all tags with status 'in_stock' belonging to a specific SKU,
 * including both creation timestamp and in-stock entry timestamp.
 */
export async function getInStockCodesForSku(skuId) {
  const supabase = createAdminClient();

  try {
    await requireAdminAuth();
    const { data: sku, error: skuErr } = await supabase.from('inventory_skus').select('*').eq('id', skuId).single();
    if (skuErr || !sku) throw new Error("SKU not found.");

    let query = supabase
      .from('tags')
      .select('id, qr_code, type, color, size, status, created_at')
      .eq('type', sku.type)
      .eq('color', sku.color)
      .eq('status', 'in_stock')
      .order('created_at', { ascending: false });

    if (sku.size) {
      query = query.eq('size', sku.size);
    } else {
      query = query.is('size', null);
    }

    const { data: tags, error: fetchErr } = await query;
    if (fetchErr) throw fetchErr;

    // Fetch inventory ledger entries to find exact scan-in timestamp for each tag
    const { data: ledgerEntries } = await supabase
      .from('inventory_ledger')
      .select('created_at, notes')
      .order('created_at', { ascending: false })
      .limit(5000);

    const ledgerMap = new Map();
    if (ledgerEntries) {
      for (const entry of ledgerEntries) {
        if (entry.notes) {
          (tags || []).forEach(tag => {
            if (entry.notes.includes(tag.qr_code) && !ledgerMap.has(tag.qr_code)) {
              ledgerMap.set(tag.qr_code, entry.created_at);
            }
          });
        }
      }
    }

    const enrichedTags = (tags || []).map(tag => ({
      ...tag,
      in_stock_at: ledgerMap.get(tag.qr_code) || tag.created_at
    }));

    return { success: true, tags: enrichedTags, sku };
  } catch (err) {
    console.error('getInStockCodesForSku error:', err);
    return { error: err.message, tags: [] };
  }
}

/**
 * Reverts a scanned tag's status back to its previous status (or 'generated')
 * and re-syncs inventory stock levels automatically.
 */
export async function revertOrDeleteScannedTag(identifier, previousStatus) {
  const supabase = createAdminClient();

  try {
    const adminProfile = await requireAdminAuth();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);

    const { data: tag, error: fetchErr } = isUuid
      ? await supabase.from('tags').select('*').eq('id', identifier).single()
      : await supabase.from('tags').select('*').eq('qr_code', identifier).single();

    let targetStatus = previousStatus && previousStatus !== tag.status ? previousStatus : 'generated';
    if (targetStatus === tag.status || targetStatus === 'in_stock') {
      targetStatus = 'generated';
    }

    const { data: updatedTag, error: updateErr } = await supabase
      .from('tags')
      .update({ status: targetStatus })
      .eq('id', tag.id)
      .select('id, qr_code, status')
      .single();

    if (updateErr) throw updateErr;

    // Log deletion/reversion in ledger
    await supabase.from('inventory_ledger').insert({
      admin_id: adminProfile.id,
      action_type: 'manual_adjustment',
      qty_change: -1,
      notes: `Reverted/deleted scan for tag ${tag.qr_code} back to status: ${targetStatus}`
    });

    // Re-sync stock levels
    await syncInventoryStockFromTags();

    revalidatePath('/admin/tags');
    revalidatePath('/admin/qr-generator');
    revalidatePath('/admin/inventory');

    return { success: true, tag: updatedTag, restoredStatus: targetStatus };
  } catch (err) {
    console.error('revertOrDeleteScannedTag error:', err);
    return { error: err.message };
  }
}

/**
 * Scans a genuine physical tag QR code to allocate and fulfill an item in an order.
 * - Validates tag is in_stock and unallocated
 * - Matches tag against unscanned order items
 * - Updates tag to 'sold' and associates order_id
 * - Decrements inventory_skus stock_level, increments sold_level, and logs to ledger
 * - Updates order scanned_quantity and fulfillment_status
 */
export async function scanProductForOrder(orderId, scannedCode) {
  const supabase = createAdminClient();

  try {
    const adminProfile = await requireAdminAuth();
    if (!orderId || !scannedCode) {
      throw new Error("Order ID and scanned code are required.");
    }

    // 1. Fetch order
    const { data: order, error: orderErr } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (orderErr || !order) {
      throw new Error(`Order not found: ${orderErr?.message || orderId}`);
    }

    if (order.payment_status === 'refunded') {
      throw new Error("Cannot prepare or allocate items: this order has been refunded.");
    }

    if (order.fulfillment_status === 'cancelled') {
      throw new Error("Cannot prepare or allocate items: this order has been cancelled.");
    }

    if (order.payment_status !== 'paid') {
      throw new Error("Cannot prepare or allocate items: order payment is not confirmed as paid.");
    }

    if (order.fulfillment_status === 'shipped') {
      throw new Error("This order has already been marked as Shipped.");
    }

    // 2. Normalize and lookup physical tag
    let identifier = scannedCode.trim();
    if (identifier.includes('/scan/')) {
      identifier = identifier.split('/scan/').pop().split('/')[0];
    }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);

    const tagQuery = supabase.from('tags').select('*');
    const { data: tag, error: tagErr } = isUuid
      ? await tagQuery.eq('id', identifier).maybeSingle()
      : await tagQuery.eq('qr_code', identifier.toUpperCase()).maybeSingle();

    if (tagErr || !tag) {
      throw new Error(`Tag "${identifier}" not found in database.`);
    }

    // Validate tag status
    if (tag.status !== 'in_stock') {
      throw new Error(`Tag "${tag.qr_code}" is currently "${tag.status}". Only "in_stock" items can be allocated to orders.`);
    }

    if (tag.order_id) {
      throw new Error(`Tag "${tag.qr_code}" is already allocated to another order.`);
    }

    // 3. Match tag against order's items that still need to be scanned
    const items = order.items || [];
    let matchedItemIndex = -1;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const required = item.quantity || 1;
      const scanned = item.scanned_quantity || 0;

      if (scanned < required) {
        const typeMatch = (item.type || '').toLowerCase() === (tag.type || '').toLowerCase();
        const colorMatch = !item.color || !tag.color || (item.color || '').toLowerCase() === (tag.color || '').toLowerCase();
        const sizeMatch = !item.size || !tag.size || item.size === tag.size;

        if (typeMatch && colorMatch && sizeMatch) {
          matchedItemIndex = i;
          break;
        }
      }
    }

    if (matchedItemIndex === -1) {
      throw new Error(`No matching unscanned item for product "${tag.type} ${tag.color || ''}" in this order.`);
    }

    // 4. Update the tag: mark as 'sold', link order_id (concurrency protected: status must still be in_stock)
    const { data: updatedTag, error: updateTagErr } = await supabase
      .from('tags')
      .update({
        status: 'sold',
        order_id: order.id,
      })
      .eq('id', tag.id)
      .eq('status', 'in_stock')
      .select('*')
      .single();

    if (updateTagErr) throw updateTagErr;

    // 5. Update matching item in order
    items[matchedItemIndex].scanned_quantity = (items[matchedItemIndex].scanned_quantity || 0) + 1;

    const scannedTags = order.scanned_tags || [];
    scannedTags.push({
      tag_id: tag.id,
      qr_code: tag.qr_code,
      type: tag.type,
      color: tag.color,
      size: tag.size,
      scanned_at: new Date().toISOString()
    });

    const totalRequired = items.reduce((sum, it) => sum + (it.quantity || 0), 0);
    const totalScanned = items.reduce((sum, it) => sum + (it.scanned_quantity || 0), 0);
    const newFulfillmentStatus = totalScanned >= totalRequired ? 'ready_to_ship' : 'partially_scanned';

    const { data: updatedOrder, error: updateOrderErr } = await supabase
      .from('orders')
      .update({
        items,
        scanned_tags: scannedTags,
        fulfillment_status: newFulfillmentStatus,
        updated_at: new Date().toISOString()
      })
      .eq('id', order.id)
      .eq('updated_at', order.updated_at)
      .eq('payment_status', 'paid')
      .neq('fulfillment_status', 'cancelled')
      .neq('fulfillment_status', 'shipped')
      .select('*')
      .single();

    if (updateOrderErr) {
      // Rollback tag status if a concurrent scan updated the order concurrently
      await supabase.from('tags').update({ status: 'in_stock', order_id: null }).eq('id', tag.id);
      throw new Error(`Order preparation was updated concurrently. Tag ${tag.qr_code} was not allocated. Please rescan.`);
    }

    // 6. Deduct physical stock from inventory_skus & log to ledger
    let skuQuery = supabase.from('inventory_skus').select('*').eq('type', tag.type).eq('color', tag.color);
    if (tag.size) skuQuery = skuQuery.eq('size', tag.size);
    const { data: matchedSku } = await skuQuery.maybeSingle();

    if (matchedSku) {
      await supabase.from('inventory_ledger').insert({
        sku_id: matchedSku.id,
        admin_id: adminProfile.id,
        action_type: 'sold_deduction',
        qty_change: -1,
        previous_stock: matchedSku.stock_level,
        new_stock: Math.max(0, matchedSku.stock_level - 1),
        notes: `Manual scan of tag ${tag.qr_code} for Order ${order.order_number}`
      });
    }

    // 7. Sync inventory counters
    await syncInventoryStockFromTags();

    await logAudit(supabase, adminProfile.id, 'SCAN_PRODUCT_FOR_ORDER', 'orders', order.id, {
      tag_qr: tag.qr_code,
      order_number: order.order_number
    });

    revalidatePath('/admin/orders');
    revalidatePath('/admin/inventory');

    return { success: true, tag: updatedTag, order: updatedOrder };
  } catch (err) {
    console.error('scanProductForOrder error:', err);
    return { error: err.message };
  }
}

/**
 * Marks an order as Shipped once all products have been manually scanned.
 * - Validates all required items have been scanned
 * - Records carrier and tracking number
 * - Transitions associated tags to 'shipped'
 * - Does NOT deduct inventory a second time
 */
export async function fulfillOrder(orderId, carrier, trackingNumber) {
  const supabase = createAdminClient();

  try {
    const adminProfile = await requireAdminAuth();
    if (!orderId) throw new Error("Order ID is required.");

    const { data: order, error: orderErr } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (orderErr || !order) {
      throw new Error(`Order not found: ${orderErr?.message || orderId}`);
    }

    if (order.payment_status === 'refunded') {
      throw new Error("Cannot mark order as shipped: this order has been refunded.");
    }

    if (order.fulfillment_status === 'cancelled') {
      throw new Error("Cannot mark order as shipped: this order has been cancelled.");
    }

    if (order.payment_status !== 'paid') {
      throw new Error("Cannot mark order as shipped: order payment is not confirmed as paid.");
    }

    const totalRequired = (order.items || []).reduce((sum, i) => sum + (i.quantity || 0), 0);
    const totalScanned = (order.items || []).reduce((sum, i) => sum + (i.scanned_quantity || 0), 0);

    if (totalScanned < totalRequired) {
      throw new Error(`Cannot mark order as shipped: Only ${totalScanned} of ${totalRequired} items have been scanned.`);
    }

    const wasAlreadyShipped = order.fulfillment_status === 'shipped';

    const shippedAt = new Date().toISOString();
    const { data: updatedOrder, error: updateErr } = await supabase
      .from('orders')
      .update({
        fulfillment_status: 'shipped',
        carrier: carrier || 'Standard',
        tracking_number: trackingNumber || null,
        shipped_at: shippedAt,
        updated_at: shippedAt
      })
      .eq('id', order.id)
      .eq('payment_status', 'paid')
      .neq('fulfillment_status', 'cancelled')
      .select('*')
      .single();

    if (updateErr) throw updateErr;

    // Transition associated tags to 'shipped'
    await supabase
      .from('tags')
      .update({ status: 'shipped' })
      .eq('order_id', order.id)
      .eq('status', 'sold');

    await logAudit(supabase, adminProfile.id, 'CONFIRM_ORDER_SHIPMENT', 'orders', order.id, {
      order_number: order.order_number,
      carrier,
      tracking_number: trackingNumber
    });

    // Non-blocking customer shipment email (skipped if order was already shipped)
    if (!wasAlreadyShipped) {
      await sendOrderShippedNotification(updatedOrder, {
        supabase,
        actorId: adminProfile.id,
      });
    }

    revalidatePath('/admin/orders');
    revalidatePath('/admin/inventory');

    return { success: true, order: updatedOrder };
  } catch (err) {
    console.error('fulfillOrder error:', err);
    return { error: err.message };
  }
}

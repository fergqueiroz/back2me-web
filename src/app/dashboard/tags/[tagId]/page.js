'use client';

import { useState, useEffect, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import IncomingShipmentWidget from '@/app/components/dashboard/IncomingShipmentWidget';
import {
  SYNTHETIC_E164_PHONE_EXAMPLE,
  SYNTHETIC_INTL_E164_PHONE_EXAMPLE,
  normalizeOptionalTagPhone,
  buildTagUpdatePayload,
  assertSingleTagUpdated,
} from '@/lib/tag-edit-utils';

export default function TagDetailPage() {
  const params = useParams();
  const router = useRouter();
  const [tag, setTag] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showDeactivateModal, setShowDeactivateModal] = useState(false);
  const [deactivating, setDeactivating] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  const fileInputRef = useRef(null);
  const [photoPreview, setPhotoPreview] = useState(null);
  const [photoFile, setPhotoFile] = useState(null);
  const [photoRemoved, setPhotoRemoved] = useState(false);

  const [formData, setFormData] = useState({
    assigned_to: '',
    category: '',
    owner_message: '',
    medical_info: '',
    photo_url: null,
    phone: ''
  });

  const supabase = createClient();

  useEffect(() => {
    loadTag();
  }, [params.tagId]);

  async function loadTag() {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;

    const { data, error } = await supabase
      .from('tags')
      .select('*')
      .eq('id', params.tagId)
      .eq('user_id', user.id)
      .single();

    if (error || !data) {
      router.push('/dashboard/tags');
      return;
    }

    setTag(data);
    setFormData({
      assigned_to: data.assigned_to || '',
      category: data.category || 'other',
      owner_message: data.owner_message || '',
      medical_info: data.medical_info || '',
      photo_url: data.photo_url || null,
      phone: data.phone || ''
    });
    setPhotoFile(null);
    setPhotoRemoved(false);
    setPhotoPreview(data.photo_url ? `/api/media/tag-photo?tagId=${encodeURIComponent(data.id)}` : null);
    setLoading(false);
  }

  const handleChange = (e) => {
    setFormData({ ...formData, [e.target.name]: e.target.value });
    setSuccessMsg(''); // Clear success message on edit
  };

  const handlePhotoSelect = (e) => {
    const file = e.target.files[0];
    if (!file) return;

    if (file.size > 5 * 1024 * 1024) {
      setError('Photo must be less than 5MB');
      return;
    }

    if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type)) {
      setError('Only JPEG, PNG, WebP, and GIF images are supported.');
      return;
    }

    setPhotoFile(file);
    setPhotoRemoved(false);
    const reader = new FileReader();
    reader.onloadend = () => {
      setPhotoPreview(reader.result);
    };
    reader.readAsDataURL(file);
    setError('');
    setSuccessMsg('');
  };

  const handlePhotoRemove = () => {
    setPhotoFile(null);
    setPhotoPreview(null);
    setPhotoRemoved(true);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    setError('');
    setSuccessMsg('');
  };

  const handleDeactivate = async () => {
    setDeactivating(true);
    setError("");
    try {
      const res = await fetch("/api/tags/deactivate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tagId: tag.id })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to deactivate tag");
      }
      setTag({ ...tag, status: "deactivated", deactivated_at: new Date().toISOString() });
      setShowDeactivateModal(false);
      setSuccessMsg("Tag has been permanently deactivated. One subscription slot has been released.");
    } catch (err) {
      setError(err.message);
      setShowDeactivateModal(false);
    } finally {
      setDeactivating(false);
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (tag?.status === 'deactivated') {
      setError('This tag has been permanently deactivated and cannot be modified.');
      return;
    }
    setSaving(true);
    setError('');
    setSuccessMsg('');

    const phoneResult = normalizeOptionalTagPhone(formData.phone);
    if (!phoneResult.valid) {
      setError(phoneResult.error);
      setSaving(false);
      return;
    }

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('You must be signed in to update this tag.');

      let uploadedPhotoUrl = null;

      // Upload new photo if selected (owner-folder-scoped inside private `tag-photos` bucket)
      if (photoFile) {
        const mimeExtMap = {
          'image/jpeg': 'jpg',
          'image/png': 'png',
          'image/webp': 'webp',
          'image/gif': 'gif',
        };
        const fileExt = mimeExtMap[photoFile.type] || 'jpg';
        const randomId = (typeof crypto !== 'undefined' && crypto.randomUUID)
          ? crypto.randomUUID()
          : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
        const filePath = `${user.id}/${randomId}.${fileExt}`;

        const { error: uploadError } = await supabase.storage
          .from('tag-photos')
          .upload(filePath, photoFile, { contentType: photoFile.type, upsert: false });

        if (uploadError) {
          throw new Error('Failed to upload photo: ' + uploadError.message);
        }

        uploadedPhotoUrl = `/api/media/tag-photo?tagId=${encodeURIComponent(tag.id)}&p=${encodeURIComponent(filePath)}`;
      }

      const updateData = buildTagUpdatePayload({
        assignedTo: formData.assigned_to,
        category: formData.category,
        ownerMessage: formData.owner_message,
        medicalInfo: formData.medical_info,
        normalizedPhone: phoneResult.phone,
        uploadedPhotoUrl,
        removePhoto: photoRemoved && Boolean(tag.photo_url),
      });

      const updateRes = await supabase
        .from('tags')
        .update(updateData)
        .eq('id', tag.id)
        .eq('user_id', user.id)
        .select('id, assigned_to, category, owner_message, medical_info, photo_url, phone');

      const savedTag = assertSingleTagUpdated(updateRes);

      setTag((prev) => (prev ? { ...prev, ...savedTag } : prev));
      setFormData({
        assigned_to: savedTag.assigned_to || '',
        category: savedTag.category || 'other',
        owner_message: savedTag.owner_message || '',
        medical_info: savedTag.medical_info || '',
        photo_url: savedTag.photo_url || null,
        phone: savedTag.phone || '',
      });
      setPhotoFile(null);
      setPhotoRemoved(false);
      setPhotoPreview(
        savedTag.photo_url
          ? `/api/media/tag-photo?tagId=${encodeURIComponent(savedTag.id)}&t=${Date.now()}`
          : null
      );
      setSuccessMsg('Changes saved successfully.');

    } catch (err) {
      setError(err?.message || 'Failed to save changes.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="dash-loading">
        <div className="dash-spinner" />
      </div>
    );
  }

  const hardwareImages = {
    wristband: {
      navy: '/products/back2mebluewristband.jpg',
      orange: '/products/back2meorangewristband.jpg',
    },
    pet_tag: {
      navy: '/products/back2mebluepettag.jpg',
      orange: '/products/back2meorangepettag.jpg',
    },
    luggage_tag: {
      navy: '/products/back2mebluetag.jpg',
      orange: '/products/back2meorangetag.jpg',
    },
    sticker: {
      navy: '/products/back2mebluesticker.PNG',
      orange: '/products/back2meorangesticker.jpg',
    }
  };

  return (
    <div className="dash-page">
      <div className="dash-section-header" style={{ marginBottom: '24px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
          <Link href="/dashboard/tags" style={{ color: '#888', textDecoration: 'none', fontSize: '1.2rem', padding: '4px' }}>
            ←
          </Link>
          <h1 className="dash-page-title" style={{ margin: 0 }}>{tag.assigned_to || 'Tag Details'}</h1>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <span className={`dash-stat-status ${tag.status === 'active' ? 'active' : tag.status === 'deactivated' ? 'danger' : 'warning'}`} style={{ position: 'static' }}>
            {tag.status === 'active' ? 'Active' : tag.status === 'deactivated' ? 'Deactivated' : 'Not Activated'}
          </span>
          <Link href={`/scan/${tag.id}`} target="_blank" className="btn btn-outline" style={{ padding: '8px 16px', fontSize: '0.8rem' }}>
            Preview Public Page
          </Link>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 300px', gap: '32px' }}>
        
        {/* Left Col: Edit Form */}
        <div style={{ background: '#fff', borderRadius: '16px', padding: '32px', border: '1px solid #e8ecf1' }}>
          <h2 className="dash-section-title">Tag Information</h2>
          {tag.status === "deactivated" && (
            <div style={{ background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", borderRadius: "12px", padding: "16px 20px", marginBottom: "20px" }}>
              <h4 style={{ margin: "0 0 4px", fontWeight: "700" }}>Permanently Deactivated</h4>
              <p style={{ margin: 0, fontSize: "0.85rem", lineHeight: "1.4" }}>
                This tag has been permanently deactivated. Its QR code and communication features are disabled, and it can never be used or reactivated again.
              </p>
            </div>
          )}
          
          {error && <div className="login-error" style={{ marginBottom: '20px' }}>{error}</div>}
          {successMsg && <div style={{ background: '#dcfce7', color: '#16a34a', padding: '10px 14px', borderRadius: '8px', marginBottom: '20px', fontSize: '0.85rem' }}>{successMsg}</div>}

          <form onSubmit={handleSave} className="login-form">

            {/* Photo Section */}
            <div className="form-group" style={{ marginBottom: '24px' }}>
              <label>Tag Photo (Optional)</label>
              <div style={{ display: 'flex', gap: '16px', alignItems: 'center' }}>
                <div 
                  onClick={() => tag.status !== 'deactivated' && fileInputRef.current?.click()}
                  style={{
                    width: '100px', height: '100px', borderRadius: '16px', background: '#f8f9fb', 
                    border: '1px dashed #d0d5dd', display: 'flex', alignItems: 'center', justifyContent: 'center',
                    cursor: tag.status === 'deactivated' ? 'default' : 'pointer', overflow: 'hidden', flexShrink: 0
                  }}
                >
                  {photoPreview ? (
                    <img src={photoPreview} alt="Preview" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  ) : (
                    <span style={{ fontSize: '1.8rem', color: '#aaa' }}>📷</span>
                  )}
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' }}>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={saving || tag.status === 'deactivated'}
                      className="btn btn-outline"
                      style={{ padding: '6px 12px', fontSize: '0.8rem' }}
                    >
                      {photoPreview ? 'Change Photo' : 'Upload Photo'}
                    </button>
                    {photoPreview && tag.status !== 'deactivated' && (
                      <button
                        type="button"
                        onClick={handlePhotoRemove}
                        disabled={saving}
                        className="btn btn-outline"
                        style={{ padding: '6px 12px', fontSize: '0.8rem', color: '#dc2626', borderColor: '#fecaca' }}
                      >
                        Remove Photo
                      </button>
                    )}
                  </div>
                  <p style={{ margin: 0, fontSize: '0.75rem', color: '#888' }}>Optional. JPEG, PNG, WebP, or GIF up to 5MB.</p>
                  <input type="file" accept="image/*" ref={fileInputRef} onChange={handlePhotoSelect} style={{ display: 'none' }} />
                </div>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '20px' }}>
              <div className="form-group">
                <label>Assigned To</label>
                <input
                  type="text"
                  name="assigned_to"
                  value={formData.assigned_to}
                  onChange={handleChange}
                  required
                />
              </div>
              <div className="form-group">
                <label>Category</label>
                <select
                  name="category"
                  value={formData.category}
                  onChange={handleChange}
                >
                  <option value="child">Child / Loved One</option>
                  <option value="pet">Pet</option>
                  <option value="luggage">Luggage / Bag</option>
                  <option value="equipment">Equipment / Gear</option>
                  <option value="personal">Personal Item</option>
                  <option value="other">Other</option>
                </select>
              </div>
            </div>

            <div className="form-group">
              <label htmlFor="phone">Override Phone Number (For Voice Calls)</label>
              <input
                type="tel"
                id="phone"
                name="phone"
                placeholder={`e.g. ${SYNTHETIC_E164_PHONE_EXAMPLE}`}
                value={formData.phone}
                onChange={handleChange}
                style={{ fontFamily: 'monospace', letterSpacing: '1px' }}
              />
              <p style={{ margin: '4px 0 0', fontSize: '0.75rem', color: '#888' }}>
                International E.164 format with country code (e.g., {SYNTHETIC_E164_PHONE_EXAMPLE} or {SYNTHETIC_INTL_E164_PHONE_EXAMPLE}). Finders can call you while your number stays private. Leave blank to use your user profile&apos;s phone globally.
              </p>
            </div>

            <div className="form-group">
              <label>Message to Finder</label>
              <textarea
                name="owner_message"
                rows={4}
                value={formData.owner_message}
                onChange={handleChange}
                style={{ width: '100%', padding: '12px 16px', border: '1px solid #d0d5dd', borderRadius: '10px', fontSize: '0.95rem', fontFamily: 'inherit' }}
              />
            </div>

            <div className="form-group">
              <label>Medical / Vital Info</label>
              <textarea
                name="medical_info"
                rows={2}
                value={formData.medical_info}
                onChange={handleChange}
                style={{ width: '100%', padding: '12px 16px', border: '1px solid #d0d5dd', borderRadius: '10px', fontSize: '0.95rem', fontFamily: 'inherit' }}
              />
            </div>

            {error && (
              <div className="login-error" role="alert" style={{ marginTop: '12px', marginBottom: 0 }}>
                {error}
              </div>
            )}
            {successMsg && (
              <div
                role="status"
                style={{
                  background: '#dcfce7',
                  color: '#16a34a',
                  padding: '10px 14px',
                  borderRadius: '8px',
                  marginTop: '12px',
                  fontSize: '0.85rem',
                }}
              >
                {successMsg}
              </div>
            )}

            <div style={{ marginTop: "16px", display: "flex", justifyContent: "flex-end" }}>
              <button type="submit" className="btn btn-navy" disabled={saving || tag.status === "deactivated"}>
                {saving ? "Saving..." : "Save Changes"}
              </button>
            </div>

            {tag.status !== "deactivated" && (
              <div style={{ marginTop: "32px", paddingTop: "20px", borderTop: "1px solid #e8ecf1" }}>
                <h4 style={{ fontSize: "0.95rem", color: "#dc2626", margin: "0 0 8px", fontWeight: "600" }}>Permanent Deactivation</h4>
                <p style={{ fontSize: "0.8rem", color: "#666", margin: "0 0 16px", lineHeight: "1.4" }}>
                  Permanently disable this tag and release 1 slot in your subscription. Once deactivated, this tag cannot be reactivated.
                </p>
                <button
                  type="button"
                  onClick={() => setShowDeactivateModal(true)}
                  style={{
                    backgroundColor: "#fff",
                    color: "#dc2626",
                    border: "1px solid #dc2626",
                    borderRadius: "8px",
                    padding: "8px 16px",
                    fontSize: "0.85rem",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  Deactivate Tag
                </button>
              </div>
            )}
          </form>
        </div>

        {/* Right Col: Tag Hardware & Scans */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
          
          <IncomingShipmentWidget tagId={tag.id} />
          <div style={{ background: '#fff', borderRadius: '16px', padding: '24px', border: '1px solid #e8ecf1' }}>
            <h3 style={{ fontSize: '1rem', color: '#1a2744', margin: '0 0 16px' }}>Tag Presentation</h3>
            
            <div style={{ display: 'flex', alignItems: 'center', gap: '16px', marginBottom: '20px' }}>
              <div className="dash-tag-icon" style={{ width: '64px', height: '64px', overflow: 'hidden', padding: 0 }}>
                <img 
                  src={hardwareImages[tag.type]?.[tag.color] || '/logo.png'} 
                  alt={tag.type} 
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }} 
                />
              </div>
              <div>
                <div style={{ fontSize: '0.85rem', color: '#888', textTransform: 'capitalize' }}>
                  {tag.type.replace('_', ' ')}
                </div>
                <div style={{ fontWeight: '600' }}>{tag.color} colored</div>
              </div>
            </div>

            <div style={{ background: '#f8f9fb', padding: '12px', borderRadius: '8px', border: '1px solid #e8ecf1' }}>
              <span style={{ fontSize: '0.75rem', color: '#888', display: 'block', marginBottom: '2px' }}>QR CODE ID</span>
              <span style={{ fontSize: '1.2rem', color: '#1a2744', fontWeight: 'bold', fontFamily: 'monospace' }}>{tag.qr_code}</span>
            </div>
            
            <div style={{ marginTop: '16px', fontSize: '0.75rem', color: '#aaa' }}>
              Activated on {new Date(tag.activated_at).toLocaleDateString()}
            </div>
          </div>

          <div style={{ background: '#fff', borderRadius: '16px', padding: '24px', border: '1px solid #e8ecf1' }}>
            <h3 style={{ fontSize: '1rem', color: '#1a2744', margin: '0 0 16px' }}>Scan Activity</h3>
            <div className="dash-empty-state small" style={{ padding: '16px', background: '#f8f9fb' }}>
              <p style={{ margin: 0, fontSize: '0.8rem' }}>No scans recorded yet.</p>
            </div>
          </div>
        </div>

      </div>
      {/* ── Confirmation Modal: Permanent Deactivation ── */}
      {showDeactivateModal && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: "rgba(0, 0, 0, 0.5)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "20px"
        }}>
          <div style={{
            background: "#fff",
            borderRadius: "16px",
            padding: "32px",
            maxWidth: "480px",
            width: "100%",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)"
          }}>
            <h3 style={{ fontSize: "1.25rem", fontWeight: "700", color: "#1a2744", margin: "0 0 16px" }}>
              Deactivate Tag?
            </h3>
            <div style={{ color: "#4b5563", fontSize: "0.95rem", lineHeight: "1.6", marginBottom: "24px" }}>
              <p style={{ margin: "0 0 12px" }}>Are you sure you want to deactivate this tag?</p>
              <p style={{ margin: "0 0 12px" }}>Once deactivated, this tag can never be used or reactivated again.</p>
              <p style={{ margin: 0 }}>Deactivating this tag will free up one slot in your subscription.</p>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "12px" }}>
              <button
                type="button"
                onClick={() => setShowDeactivateModal(false)}
                className="btn btn-outline"
                disabled={deactivating}
                style={{ padding: "8px 16px", fontSize: "0.9rem" }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDeactivate}
                disabled={deactivating}
                style={{
                  backgroundColor: "#dc2626",
                  color: "#fff",
                  border: "none",
                  borderRadius: "8px",
                  padding: "8px 18px",
                  fontSize: "0.9rem",
                  fontWeight: "600",
                  cursor: deactivating ? "wait" : "pointer"
                }}
              >
                {deactivating ? "Deactivating..." : "Deactivate Tag"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
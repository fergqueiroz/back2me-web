'use client';

import { useState, useEffect, useRef } from 'react';

// Exact preserved shipping zone pricing and timings
import { 
  shippingZones, 
  COUNTRIES, 
  US_STATES, 
  CA_PROVINCES, 
  validateAddress 
} from "@/lib/shipping-zones";

export { shippingZones, COUNTRIES, US_STATES, CA_PROVINCES, validateAddress };

export default function ShippingStage({ hardwareTotal, onShippingUpdate }) {
  const [address, setAddress] = useState({
    name: '',
    email: '',
    street: '',
    line2: '',
    city: '',
    state: '',
    zip: '',
    country: 'US', // Default to US
    zone: 'domestic_eua'
  });

  const [touched, setTouched] = useState({});
  const [method, setMethod] = useState('standard'); // 'standard' or 'express'

  const handleCountryChange = (e) => {
    const countryCode = e.target.value;
    const countryObj = COUNTRIES.find(c => c.code === countryCode);
    const newZone = countryObj ? countryObj.zone : 'domestic_eua';

    const updated = {
      ...address,
      country: countryCode,
      zone: newZone,
      state: countryCode === 'US' ? '' : address.state, // Reset state if switching country
    };
    setAddress(updated);
    updateParent(newZone, method, updated);
  };

  const handleMethodChange = (m) => {
    setMethod(m);
    if (address.zone) {
      updateParent(address.zone, m, address);
    }
  };

  const updateParent = (zKey, mKey, currentAddress) => {
    const zone = shippingZones[zKey] || shippingZones.domestic_eua;
    let price = mKey === 'standard' ? zone.standard : zone.express;
    
    // Check for Free Shipping Rule: Only domestic EUA and hardware >= $15
    if (mKey === 'standard' && zone.free_eligible && hardwareTotal >= 15) {
      price = 0;
    }

    const addr = currentAddress || address;
    const { isValid, errors } = validateAddress(addr);

    onShippingUpdate({
      zoneKey: zKey,
      zoneName: zone.name,
      methodName: mKey === 'standard' ? 'Standard Economy' : 'Priority Express',
      price: price,
      days: mKey === 'standard' ? zone.std_time : zone.exp_time,
      customerName: addr.name,
      customerEmail: addr.email,
      customerAddress: {
        line1: addr.street,
        line2: addr.line2 || '',
        city: addr.city,
        state: addr.state,
        postal_code: addr.zip,
        country: addr.country, // Verified ISO country code!
      },
      isValid,
      errors,
    });
  };

  // Sync address data to parent whenever fields change
  const isFirstRender = useRef(true);
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      updateParent(address.zone, method, address);
      return;
    }
    updateParent(address.zone, method, address);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address.name, address.email, address.street, address.line2, address.city, address.state, address.zip, address.country, hardwareTotal]);

  const { errors } = validateAddress(address);

  const markTouched = (field) => {
    setTouched(prev => ({ ...prev, [field]: true }));
  };

  const currentZone = shippingZones[address.zone] || shippingZones.domestic_eua;

  return (
    <div className="shipping-stage-container">
      <div className="shipping-form-card">
        <h3>Contact & Shipping Address</h3>
        <div className="form-grid">
          <div className="form-group full">
            <label>Country / Region</label>
            <select 
              value={address.country} 
              onChange={handleCountryChange}
              id="shipping-country-select"
            >
              <optgroup label="Popular Countries">
                <option value="US">United States (Domestic)</option>
                <option value="CA">Canada</option>
                <option value="GB">United Kingdom</option>
                <option value="MX">Mexico</option>
              </optgroup>
              <optgroup label="All Supported Countries">
                {COUNTRIES.map(c => (
                  <option key={c.code} value={c.code}>{c.name}</option>
                ))}
              </optgroup>
            </select>
          </div>

          <div className="form-group full">
            <label>Full Name</label>
            <input 
              type="text" 
              placeholder="John Doe" 
              value={address.name} 
              onChange={e => setAddress({...address, name: e.target.value})} 
              onBlur={() => markTouched('name')}
              style={touched.name && errors.name ? { borderColor: '#E53935' } : {}}
            />
            {touched.name && errors.name && <span style={{ color: '#E53935', fontSize: '11px', marginTop: '4px', display: 'block' }}>{errors.name}</span>}
          </div>

          <div className="form-group full">
            <label>Email Address</label>
            <input 
              type="email" 
              placeholder="john@example.com" 
              value={address.email} 
              onChange={e => setAddress({...address, email: e.target.value})} 
              onBlur={() => markTouched('email')}
              style={touched.email && errors.email ? { borderColor: '#E53935' } : {}}
            />
            {touched.email && errors.email && <span style={{ color: '#E53935', fontSize: '11px', marginTop: '4px', display: 'block' }}>{errors.email}</span>}
          </div>

          <div className="form-group full">
            <label>Street Address</label>
            <input 
              type="text" 
              placeholder="123 Security St" 
              value={address.street} 
              onChange={e => setAddress({...address, street: e.target.value})} 
              onBlur={() => markTouched('street')}
              style={touched.street && errors.street ? { borderColor: '#E53935' } : {}}
            />
            {touched.street && errors.street && <span style={{ color: '#E53935', fontSize: '11px', marginTop: '4px', display: 'block' }}>{errors.street}</span>}
          </div>

          <div className="form-group full">
            <label>Apartment, Suite, Unit (Optional)</label>
            <input 
              type="text" 
              placeholder="Apt 4B, Suite 200, Unit 12" 
              value={address.line2} 
              onChange={e => setAddress({...address, line2: e.target.value})} 
            />
          </div>

          <div className="form-group half">
            <label>City</label>
            <input 
              type="text" 
              placeholder="New York" 
              value={address.city} 
              onChange={e => setAddress({...address, city: e.target.value})} 
              onBlur={() => markTouched('city')}
              style={touched.city && errors.city ? { borderColor: '#E53935' } : {}}
            />
            {touched.city && errors.city && <span style={{ color: '#E53935', fontSize: '11px', marginTop: '4px', display: 'block' }}>{errors.city}</span>}
          </div>

          <div className="form-group half">
            <label>{address.country === 'US' ? 'State' : (address.country === 'CA' ? 'Province' : 'State / Province / Region')}</label>
            {address.country === 'US' ? (
              <select 
                value={address.state} 
                onChange={e => setAddress({...address, state: e.target.value})}
                onBlur={() => markTouched('state')}
                style={touched.state && errors.state ? { borderColor: '#E53935' } : {}}
              >
                <option value="">Select State...</option>
                {US_STATES.map(st => (
                  <option key={st.code} value={st.code}>{st.name} ({st.code})</option>
                ))}
              </select>
            ) : address.country === 'CA' ? (
              <select 
                value={address.state} 
                onChange={e => setAddress({...address, state: e.target.value})}
                onBlur={() => markTouched('state')}
                style={touched.state && errors.state ? { borderColor: '#E53935' } : {}}
              >
                <option value="">Select Province...</option>
                {CA_PROVINCES.map(pr => (
                  <option key={pr.code} value={pr.code}>{pr.name} ({pr.code})</option>
                ))}
              </select>
            ) : (
              <input 
                type="text" 
                placeholder="Region / County" 
                value={address.state} 
                onChange={e => setAddress({...address, state: e.target.value})} 
                onBlur={() => markTouched('state')}
                style={touched.state && errors.state ? { borderColor: '#E53935' } : {}}
              />
            )}
            {touched.state && errors.state && <span style={{ color: '#E53935', fontSize: '11px', marginTop: '4px', display: 'block' }}>{errors.state}</span>}
          </div>

          <div className="form-group half">
            <label>{address.country === 'US' ? 'ZIP Code' : 'Postal Code'}</label>
            <input 
              type="text" 
              placeholder={address.country === 'US' ? '20152' : (address.country === 'CA' ? 'M5H 2N2' : '10001')} 
              value={address.zip} 
              onChange={e => setAddress({...address, zip: e.target.value})} 
              onBlur={() => markTouched('zip')}
              style={touched.zip && errors.zip ? { borderColor: '#E53935' } : {}}
            />
            {touched.zip && errors.zip && <span style={{ color: '#E53935', fontSize: '11px', marginTop: '4px', display: 'block' }}>{errors.zip}</span>}
          </div>

          <div className="form-group half">
            <label>Shipping Tier</label>
            <div style={{ padding: '12px 16px', background: '#F8F9FB', borderRadius: '8px', fontSize: '0.9rem', color: '#1A2744', fontWeight: '500' }}>
              📍 {currentZone.name}
            </div>
          </div>
        </div>

        <div className="shipping-methods-section">
          <h3>Choose Shipping Method</h3>
          
          {address.country !== 'US' && (
            <div className="import-tax-notice">
              <p>⚠️ <strong>International Notice:</strong> Import duties, taxes, and brokerage fees are not included in the product price or shipping cost. These charges are the buyer&apos;s responsibility and are collected by your country&apos;s customs office.</p>
            </div>
          )}

          <div className={`method-card ${method === 'standard' ? 'active' : ''}`} onClick={() => handleMethodChange('standard')}>
            <div className="method-info">
              <strong>Standard Economy ({currentZone.std_time})</strong>
              <p>Reliable tracking included.</p>
            </div>
            <div className="method-price">
              {(currentZone.free_eligible && hardwareTotal >= 15) ? (
                <span className="free-text">FREE</span>
              ) : (
                `$${currentZone.standard.toFixed(2)}`
              )}
            </div>
          </div>

          <div className={`method-card ${method === 'express' ? 'active' : ''}`} onClick={() => handleMethodChange('express')}>
            <div className="method-info">
              <strong>Priority Express ({currentZone.exp_time})</strong>
              <p>Direct courier delivery with priority handling.</p>
            </div>
            <div className="method-price">
              $${currentZone.express.toFixed(2)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

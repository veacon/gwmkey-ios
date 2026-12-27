import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { UNKNOWN_GWM_VEHICLE } from '../src/features/vehicle/gwmPreviewState.ts';

test('GWM preview never invents vehicle telemetry without a trusted provider', () => {
  for (const [field, value] of Object.entries(UNKNOWN_GWM_VEHICLE)) {
    assert.equal(value, null, `${field} must remain unknown`);
  }
});

test('GWM native bridge exposes diagnostics but no GATT frame write entry', () => {
  const plugin = readFileSync(new URL('../native/android/GwmBluetoothKeyPlugin.java', import.meta.url), 'utf8');
  const transport = readFileSync(new URL('../native/android/GwmBleTransport.java', import.meta.url), 'utf8');
  assert.match(plugin, /@PluginMethod public void scan\(/);
  assert.match(plugin, /@PluginMethod public void connect\(/);
  assert.doesNotMatch(plugin, /@PluginMethod public void (?:send|buildControlFrame)\(/);
  assert.doesNotMatch(transport, /writeCharacteristic|boolean write\(/);
});

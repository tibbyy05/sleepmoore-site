// The app's sound catalogue, as far as a shared mix link needs it (/mix/?shared=rain:75,...).
// Ids and names copy the app's src/audio/catalog.ts; `site` is the sound this website can play
// for it (public/audio/<id>.*), missing where the sound is in the app only. Narration and the
// wake sound are left out, as the app's decodeShared() drops them too.
// Plain data only: the shared-mix page inlines it.
import type { SoundId } from './worlds';

export type AppSound = { name: string; icon: string; site?: SoundId };

export const APP_SOUNDS: Record<string, AppSound> = {
  rain: { name: 'Rain', icon: 'rain', site: 'rain' },
  'heavy-rain': { name: 'Heavy rain', icon: 'rain', site: 'heavy-rain' },
  'rain-pond': { name: 'Rain on a pond', icon: 'rain' },
  'rain-umbrella': { name: 'Rain on an umbrella', icon: 'rain' },
  'rain-leaf': { name: 'Rain on leaves', icon: 'rain' },
  'rain-streets': { name: 'Rain on the streets', icon: 'rain' },
  'rain-storm': { name: 'Storm', icon: 'thunder', site: 'rain-storm' },
  ocean: { name: 'Ocean waves', icon: 'waves', site: 'ocean' },
  stream: { name: 'Waterfall', icon: 'water', site: 'stream' },
  ferry: { name: 'Night ferry', icon: 'boat', site: 'ferry' },
  wind: { name: 'Wind', icon: 'wind', site: 'wind' },
  fire: { name: 'Fireplace', icon: 'fire', site: 'fire' },
  night: { name: 'Crickets', icon: 'night', site: 'night' },
  snow: { name: 'Snowfall', icon: 'snow', site: 'snow' },
  thunder: { name: 'Distant thunder', icon: 'thunder', site: 'thunder' },
  palms: { name: 'Rustling palms', icon: 'palms', site: 'palms' },
  chimes: { name: 'Wind chimes', icon: 'chimes', site: 'chimes' },
  train: { name: 'Night train', icon: 'train', site: 'train' },
  fan: { name: 'Fan', icon: 'fan', site: 'fan' },
  'fan-electric': { name: 'Electric fan', icon: 'fan' },
  white: { name: 'White noise', icon: 'waveform', site: 'white' },
  pink: { name: 'Pink noise', icon: 'waveform', site: 'pink' },
  brown: { name: 'Brown noise', icon: 'waveform', site: 'brown' },
  green: { name: 'Green noise', icon: 'waveform', site: 'green' },
  delta: { name: 'Delta waves', icon: 'waveform' },
  theta: { name: 'Theta waves', icon: 'waveform' },
  alpha: { name: 'Alpha waves', icon: 'waveform' },
  isochronic: { name: 'Isochronic pulses', icon: 'waveform' },
  'welcome-melody': { name: 'Soft strings', icon: 'waveform' },
  'calm-pad': { name: 'Calm pad', icon: 'waveform', site: 'calm-pad' },
};

/** Worlds in the app that are not website worlds (WORLDS in worlds.ts covers the rest). */
export const APP_ONLY_WORLDS: Record<string, { name: string; focus: string }> = {
  'lighthouse-point': { name: 'Lighthouse Point', focus: '50% 34%' },
};

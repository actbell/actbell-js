// Poll a temperature and ring maintenance while it is too hot; resolve when it recovers.
// ACTBELL_API_KEY=tk_test_... ACTBELL_PROJECT_ID=prj_... node examples/machine-watch.mjs
import { ActBell } from 'actbell';

const actbell = new ActBell();
const key = 'line2/press-07/overheat';
let hot = false;

async function readTemperature() {
  return 60 + Math.random() * 50; // replace with your PLC / OPC UA / MQTT read
}

setInterval(async () => {
  const t = await readTemperature();
  if (t > 95 && !hot) {
    hot = true;
    await actbell.alerts.trigger({ title: `Press P-07 ${t.toFixed(1)}°C`, priority: 'high', dedup_key: key, fields: { temperature_c: t } });
  } else if (t < 80 && hot) {
    hot = false;
    await actbell.alerts.resolve({ dedup_key: key, note: `Back to ${t.toFixed(1)}°C` });
  }
}, 10_000);

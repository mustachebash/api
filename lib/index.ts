import { app } from './app.js';
import { runtime } from './config.js';
import log from './utils/log.js';
import { syncProductAvailability } from './services/products.js';

async function runProductAvailabilitySync() {
	try {
		await syncProductAvailability();
	} catch (err) {
		log.error({ err }, 'Scheduled product availability sync failed');
	} finally {
		setTimeout(runProductAvailabilitySync, 60_000).unref();
	}
}

app.listen(4000, () => {
	log.info(`Mustache Bash API ${runtime.version} listening on port 4000`);
	void runProductAvailabilitySync();
});

import './style.css';
import { isNativeApp } from './services/geoSource';
import { AppController } from './ui/appController';

const app = new AppController();
app.init().catch((err) => {
  console.error('Errore avvio CicloAnts:', err);
});

// Service worker solo per il sito: l'app Android si aggiorna con l'APK (vedi services/updates.ts)
if ('serviceWorker' in navigator && import.meta.env.PROD && !isNativeApp()) {
  window.addEventListener('load', () => {
    // Al primo avvio il SW "prende" la pagina senza che sia un aggiornamento
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) window.dispatchEvent(new Event('cicloants:web-update'));
    });
    navigator.serviceWorker
      .register('./sw.js')
      .then((reg) => {
        // Una pagina lasciata aperta per giorni deve accorgersi delle nuove versioni
        const check = () => void reg.update().catch(() => {});
        window.setInterval(check, 30 * 60_000);
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') check();
        });
      })
      .catch(() => {});
  });
}

import './style.css';
import { AppController } from './ui/appController';

const app = new AppController();
app.init().catch((err) => {
  console.error('Errore avvio CicloAnts:', err);
});

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

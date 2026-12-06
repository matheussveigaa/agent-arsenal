import { createRoot } from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
import './shared/styles/base.css';
import './shared/styles/motion.css';
import { App } from './app/App';

createRoot(document.getElementById('root')!).render(<App />);

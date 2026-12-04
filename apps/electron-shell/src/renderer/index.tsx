import { createRoot } from 'react-dom/client';

import { App } from './App';
import './styles/app.css';

const container = document.getElementById('root');
if (container === null) {
  throw new Error('#root is missing from index.html');
}

// Deliberately not wrapped in StrictMode: its double-invoked effects would ask
// the main process to create the native host window twice in development.
createRoot(container).render(<App />);

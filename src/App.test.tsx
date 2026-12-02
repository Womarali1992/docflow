import { cleanup, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import App from './App';

it('shows an unknown URL without requiring an account or opening the advisor layout', () => {
  const originalUrl = window.location.href;
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    window.history.replaceState(null, '', '/nonexistent-page');
    render(<App />);
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  } finally {
    cleanup();
    consoleError.mockRestore();
    window.history.replaceState(null, '', originalUrl);
  }
});

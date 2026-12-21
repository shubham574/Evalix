import React from 'react';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Dashboard from './pages/Dashboard';

vi.mock('@clerk/clerk-react', () => ({
  useUser: () => ({ user: { firstName: 'Asha' } }),
  UserButton: () => <div data-testid="user-button" />,
}));

// A plain function (not vi.fn): vitest's spy reports a rejected result as a test failure.
let historyImpl = async () => ({ totalAttempts: 0, attempts: [] });
const history = {
  mockResolvedValue: (v) => { historyImpl = async () => v; },
  fail: (err) => { historyImpl = () => Promise.reject(err); },
};
vi.mock('./api/evalixV1', () => ({
  evalixV1: { getMyPracticeHistory: () => historyImpl() },
}));

const renderDashboard = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>
    </QueryClientProvider>
  );

describe('Dashboard', () => {
  beforeEach(() => history.mockResolvedValue({ totalAttempts: 0, attempts: [] }));

  it('greets the user and offers only the two features', async () => {
    history.mockResolvedValue({ totalAttempts: 0, attempts: [] });
    renderDashboard();
    expect(screen.getByText(/Welcome back, Asha\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Roast my resume/i })).toHaveAttribute('href', '/roast');
    expect(screen.getByRole('link', { name: /Live interview/i })).toHaveAttribute('href', '/interview');
  });

  it('shows an empty state before the first interview', async () => {
    history.mockResolvedValue({ totalAttempts: 0, attempts: [] });
    renderDashboard();
    expect(await screen.findByText('No interviews yet.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Start your first interview/i })).toHaveAttribute('href', '/interview');
  });

  it('lists past interviews newest first with real stats', async () => {
    history.mockResolvedValue({
      totalAttempts: 2,
      attempts: [
        { reportId: 'r1', targetRole: 'Backend Engineer', overallPracticePercent: 52, practicedAt: '2026-12-01T10:00:00Z', practiceMode: 'REALISTIC_MOCK' },
        { reportId: 'r2', targetRole: 'Full Stack Developer', overallPracticePercent: 78.4, practicedAt: '2026-12-20T10:00:00Z', practiceMode: 'REALISTIC_MOCK' },
      ],
    });
    renderDashboard();
    const rows = await screen.findAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Full Stack Developer');
    expect(rows[1]).toHaveTextContent('Backend Engineer');
    expect(screen.getByText('Interviews').nextSibling).toHaveTextContent('2');
    expect(screen.getByText('Latest score').nextSibling).toHaveTextContent('78%');
    expect(screen.getByText('Best score').nextSibling).toHaveTextContent('78%');
  });

  it('says so when history cannot be loaded', async () => {
    history.fail(new Error('offline'));
    renderDashboard();
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn.t load your interview history/i);
  });
});

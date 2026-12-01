import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import AdminUsers from './Users';

const get = vi.fn();
const toastError = vi.fn();
const toastSuccess = vi.fn();

vi.mock('../../utils/api', () => ({
  default: { get: (...a) => get(...a) },
  isTimeoutError: (err) => err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || err?.code === 'ERR_CANCELED'
}));

vi.mock('react-hot-toast', () => ({
  default: { error: (...a) => toastError(...a), success: (...a) => toastSuccess(...a) }
}));

const USER = (id, name) => ({
  id, full_name: name, email: `${name.toLowerCase()}@example.com`,
  current_plan: 'gold', status: 'active', referral_count: 0, created_at: '2026-01-01T00:00:00.000Z'
});

// Backend contract: res.json({ success: true, data: { users, total, page, limit } })
const okResponse = (users, total = users.length, page = 1, limit = 20) => ({
  status: 200,
  data: { success: true, data: { users, total, page, limit } }
});

const okPlanChanges = () => ({ status: 200, data: { success: true, data: [] } });

// The component also fetches /admin/plan-change-requests on mount through the
// same api mock, so assertions on the users list must filter by URL.
const usersCalls = () => get.mock.calls.filter(([url]) => String(url).startsWith('/admin/users'));

describe('AdminUsers', () => {
  beforeEach(() => {
    get.mockReset();
    toastError.mockReset();
    toastSuccess.mockReset();
    get.mockImplementation((url) => Promise.resolve(
      String(url).startsWith('/admin/users')
        ? okResponse([USER('u-1', 'Alice'), USER('u-2', 'Bob')])
        : okPlanChanges()
    ));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('triggers the users API call on mount', async () => {
    render(<AdminUsers />);
    await waitFor(() => expect(get).toHaveBeenCalledWith('/admin/users?page=1&limit=20&search='));
  });

  it('renders users returned by the API', async () => {
    render(<AdminUsers />);
    expect(await screen.findByText('Alice')).toBeTruthy();
    expect(screen.getByText('Bob')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the empty state when the API returns no users', async () => {
    get.mockResolvedValue(okResponse([]));
    render(<AdminUsers />);
    expect(await screen.findByText('No users found')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows an error state with a Retry button when the API fails', async () => {
    get.mockRejectedValue(new Error('network down'));
    render(<AdminUsers />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Failed to load users')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByText('No users found')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('handles 401 Unauthorized with a session message', async () => {
    get.mockRejectedValue({ response: { status: 401 } });
    render(<AdminUsers />);
    expect(await screen.findByText('Your session has expired. Please log in again.')).toBeTruthy();
  });

  it('handles 403 Forbidden with a permission message', async () => {
    get.mockRejectedValue({ response: { status: 403 } });
    render(<AdminUsers />);
    expect(await screen.findByText('You do not have permission to view users.')).toBeTruthy();
  });

  it('handles 500 server errors with a server message', async () => {
    get.mockRejectedValue({ response: { status: 500 } });
    render(<AdminUsers />);
    expect(await screen.findByText('Server error while loading users. Please try again.')).toBeTruthy();
  });

  it('handles request timeouts', async () => {
    get.mockRejectedValue({ code: 'ECONNABORTED', message: 'timeout of 240000ms exceeded' });
    render(<AdminUsers />);
    expect(await screen.findByText('The request timed out. Please try again.')).toBeTruthy();
  });

  it('retries successfully after a failure', async () => {
    let usersAttempt = 0;
    get.mockImplementation((url) => {
      if (!String(url).startsWith('/admin/users')) return Promise.resolve(okPlanChanges());
      usersAttempt += 1;
      return usersAttempt === 1
        ? Promise.reject({ response: { status: 500 } })
        : Promise.resolve(okResponse([USER('u-3', 'Carol')]));
    });
    render(<AdminUsers />);

    const retry = await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(retry);

    expect(await screen.findByText('Carol')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(usersCalls()).toHaveLength(2);
    expect(usersCalls()[1][0]).toBe('/admin/users?page=1&limit=20&search=');
  });

  it('resets the loading state after a successful response', async () => {
    render(<AdminUsers />);
    await screen.findByText('Alice');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('resets the loading state after a failed response', async () => {
    get.mockRejectedValue(new Error('boom'));
    render(<AdminUsers />);
    await screen.findByRole('alert');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('searches users when the Search button is clicked', async () => {
    render(<AdminUsers />);
    await screen.findByText('Alice');

    fireEvent.change(screen.getByLabelText('Search users'), { target: { value: 'john' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    await waitFor(() => expect(get).toHaveBeenLastCalledWith('/admin/users?page=1&limit=20&search=john'));
  });

  it('paginates using the page count derived from the total', async () => {
    get.mockResolvedValue(okResponse([USER('u-1', 'Alice')], 40, 1, 20));
    render(<AdminUsers />);
    await screen.findByText('Alice');

    fireEvent.click(screen.getByRole('button', { name: 'Page 2' }));
    await waitFor(() => expect(get).toHaveBeenLastCalledWith('/admin/users?page=2&limit=20&search='));
  });

  it('loads users when the route is navigated to directly', async () => {
    render(
      <MemoryRouter initialEntries={['/admin/users']}>
        <Routes>
          <Route path="/admin/users" element={<AdminUsers />} />
        </Routes>
      </MemoryRouter>
    );
    await waitFor(() => expect(get).toHaveBeenCalledWith('/admin/users?page=1&limit=20&search='));
    expect(await screen.findByText('Alice')).toBeTruthy();
  });

  it('does not fire duplicate requests while one is in flight', async () => {
    let resolveUsers;
    get.mockImplementation((url) => {
      if (!String(url).startsWith('/admin/users')) return Promise.resolve(okPlanChanges());
      return new Promise((resolve) => { resolveUsers = resolve; });
    });
    render(<AdminUsers />);

    await waitFor(() => expect(usersCalls()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(usersCalls()).toHaveLength(1);

    await act(async () => { resolveUsers(okResponse([USER('u-1', 'Alice')])); });
    expect(await screen.findByText('Alice')).toBeTruthy();
    expect(usersCalls()).toHaveLength(1);
  });
});

import { useEffect, useState } from 'react';
import { adminApi } from '@/services/api';
import { ArrowLeftRight, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

const AdminTransfers = () => {
  const [transfers, setTransfers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [status, setStatus] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  useEffect(() => {
    loadTransfers();
  }, [page, status, startDate, endDate]);

  const loadTransfers = async () => {
    try {
      setLoading(true);

      const response = await adminApi.getTransfers({
        page,
        limit: 20,
        status,
        startDate: startDate || undefined,
        endDate: endDate || undefined
      });

      setTransfers(response.data.data.transfers || []);
      setTotalPages(response.data.data.pagination.pages || 1);
    } catch (error) {
      toast.error('Failed to load transfers');
    } finally {
      setLoading(false);
    }
  };

  const resetFilters = () => {
    setStatus('');
    setStartDate('');
    setEndDate('');
    setPage(1);
  };

  const formatCurrency = (amount) =>
    new Intl.NumberFormat('en-NG', {
      style: 'currency',
      currency: 'NGN',
      maximumFractionDigits: 2
    }).format(Number(amount) || 0);

  const formatDate = (value) =>
    value ? new Date(value).toLocaleString() : 'N/A';

  const formatStatus = (value) =>
    value?.replace(/_/g, ' ').replace(/\b\w/g, char =>
      char.toUpperCase()
    ) || 'Unknown';

  const getStatusStyle = (value) => {
    switch (value) {
      case 'success':
        return 'bg-green-100 text-green-700';
      case 'processing':
      case 'pending':
        return 'bg-yellow-100 text-yellow-700';
      case 'failed':
      case 'reversed':
        return 'bg-red-100 text-red-700';
      default:
        return 'bg-gray-100 text-gray-700';
    }
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div>
          <h2 className="text-2xl font-bold text-gray-900">
            Admin Transfers
          </h2>
          <p className="text-sm text-gray-500 mt-1">
            Monitor artisan withdrawals and Paystack transfer statuses.
          </p>
        </div>

        <button
          onClick={loadTransfers}
          disabled={loading}
          className="flex items-center gap-2 px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw size={16} />
          Refresh
        </button>
      </div>

      <div className="bg-white rounded-xl border border-gray-200 p-4 mb-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
            className="px-4 py-2 border border-gray-300 rounded-lg"
          >
            <option value="">All Statuses</option>
            <option value="pending">Pending</option>
            <option value="processing">Processing</option>
            <option value="success">Successful</option>
            <option value="failed">Failed</option>
            <option value="reversed">Reversed</option>
            <option value="cancelled">Cancelled</option>
          </select>

          <div>
            <label className="block text-xs text-gray-500 mb-1">
              Start Date
            </label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => {
                setStartDate(e.target.value);
                setPage(1);
              }}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg"
            />
          </div>

          <div>
            <label className="block text-xs text-gray-500 mb-1">
              End Date
            </label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => {
                setEndDate(e.target.value);
                setPage(1);
              }}
              className="w-full px-4 py-2 border border-gray-300 rounded-lg"
            />
          </div>

          <button
            onClick={resetFilters}
            className="px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50"
          >
            Clear Filters
          </button>
        </div>
      </div>

      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                {[
                  'Artisan',
                  'Amount',
                  'Bank',
                  'Account',
                  'Transfer Reference',
                  'Status',
                  'Requested'
                ].map((heading) => (
                  <th
                    key={heading}
                    className="px-5 py-3 text-left text-xs font-medium text-gray-500 uppercase whitespace-nowrap"
                  >
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>

            <tbody className="divide-y divide-gray-200">
              {loading ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-6 py-10 text-center text-sm text-gray-500"
                  >
                    Loading transfers...
                  </td>
                </tr>
              ) : transfers.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-6 py-10 text-center text-sm text-gray-500"
                  >
                    <ArrowLeftRight
                      className="mx-auto mb-2 text-gray-400"
                      size={28}
                    />
                    No withdrawal records found.
                  </td>
                </tr>
              ) : (
                transfers.map((transfer) => (
                  <tr key={transfer._id} className="hover:bg-gray-50">
                    <td className="px-5 py-4">
                      <p className="text-sm font-medium text-gray-900">
                        {transfer.payeeId?.fullName || 'Unknown artisan'}
                      </p>
                      <p className="text-xs text-gray-500">
                        {transfer.payeeId?.email || ''}
                      </p>
                    </td>

                    <td className="px-5 py-4 text-sm font-medium text-gray-900 whitespace-nowrap">
                      {formatCurrency(transfer.amount)}
                    </td>

                    <td className="px-5 py-4 text-sm text-gray-700">
                      {transfer.bankName || 'N/A'}
                    </td>

                    <td className="px-5 py-4 text-sm text-gray-700">
                      {transfer.accountNumberLast4
                        ? `****${transfer.accountNumberLast4}`
                        : 'N/A'}
                    </td>

                    <td className="px-5 py-4 text-xs text-gray-600 max-w-xs break-all">
                      {transfer.paystackTransferReference || 'N/A'}
                    </td>

                    <td className="px-5 py-4">
                      <span
                        className={`inline-flex px-2 py-1 rounded-full text-xs font-medium ${getStatusStyle(transfer.status)}`}
                      >
                        {formatStatus(transfer.status)}
                      </span>
                      {transfer.failureReason && (
                        <p className="text-xs text-red-600 mt-1 max-w-xs">
                          {transfer.failureReason}
                        </p>
                      )}
                    </td>

                    <td className="px-5 py-4 text-xs text-gray-600 whitespace-nowrap">
                      {formatDate(transfer.createdAt)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between px-5 py-4 border-t border-gray-200">
          <p className="text-sm text-gray-500">
            Page {page} of {totalPages}
          </p>

          <div className="flex gap-2">
            <button
              onClick={() => setPage(current => Math.max(1, current - 1))}
              disabled={page === 1 || loading}
              className="px-3 py-2 border border-gray-300 rounded-lg text-sm disabled:opacity-40"
            >
              Previous
            </button>

            <button
              onClick={() =>
                setPage(current => Math.min(totalPages, current + 1))
              }
              disabled={page >= totalPages || loading}
              className="px-3 py-2 border border-gray-300 rounded-lg text-sm disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AdminTransfers;
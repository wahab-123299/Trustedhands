
import { useEffect, useState } from 'react';
import { adminApi } from '@/services/api';
import { ClipboardList, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

const AdminAuditLogs = () => {
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [action, setAction] = useState('');
  const [targetType, setTargetType] = useState('');
  const [status, setStatus] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  useEffect(() => {
    loadAuditLogs();
  }, [page, action, targetType, status, startDate, endDate]);

  const loadAuditLogs = async () => {
    try {
      setLoading(true);

      const response = await adminApi.getAuditLogs({
        page,
        limit: 20,
        action,
        targetType,
        status,
        startDate: startDate || undefined,
        endDate: endDate ? `${endDate}T23:59:59.999` : undefined
      });

      setLogs(response.data.data.auditLogs || []);
      setTotalPages(response.data.data.pagination.pages || 1);
    } catch (error) {
      toast.error('Failed to load audit logs');
    } finally {
      setLoading(false);
    }
  };

  const resetFilters = () => {
    setAction('');
    setTargetType('');
    setStatus('');
    setStartDate('');
    setEndDate('');
    setPage(1);
  };

  const formatAction = (value) =>
    value?.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase()) || 'Unknown';

  const formatDate = (value) =>
    value ? new Date(value).toLocaleString() : 'N/A';

  const getStatusStyle = (value) =>
    value === 'success'
      ? 'bg-green-100 text-green-700'
      : 'bg-red-100 text-red-700';

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div>
          <h2 className="text-2xl font-bold text-gray-900">Admin Audit Logs</h2>
          <p className="text-sm text-gray-500 mt-1">
            Review administrator actions and important system changes.
          </p>
        </div>

        <button
          onClick={loadAuditLogs}
          disabled={loading}
          className="flex items-center gap-2 px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw size={16} />
          Refresh
        </button>
      </div>

      <div className="bg-white rounded-xl border border-gray-200 p-4 mb-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          <select
            value={action}
            onChange={(e) => {
              setAction(e.target.value);
              setPage(1);
            }}
            className="px-4 py-2 border border-gray-300 rounded-lg"
          >
            <option value="">All Actions</option>
            <option value="user_activated">User Activated</option>
            <option value="user_deactivated">User Deactivated</option>
            <option value="artisan_verification_approved">Artisan Approved</option>
            <option value="artisan_verification_rejected">Artisan Rejected</option>
            <option value="dispute_resolved">Dispute Resolved</option>
            <option value="press_article_created">Article Created</option>
            <option value="press_article_updated">Article Updated</option>
            <option value="press_article_deleted">Article Deleted</option>
          </select>

          <select
            value={targetType}
            onChange={(e) => {
              setTargetType(e.target.value);
              setPage(1);
            }}
            className="px-4 py-2 border border-gray-300 rounded-lg"
          >
            <option value="">All Target Types</option>
            <option value="user">User</option>
            <option value="artisan">Artisan</option>
            <option value="dispute">Dispute</option>
            <option value="transaction">Transaction</option>
            <option value="refund">Refund</option>
            <option value="press_article">Press Article</option>
            <option value="system">System</option>
          </select>

          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
            className="px-4 py-2 border border-gray-300 rounded-lg"
          >
            <option value="">All Statuses</option>
            <option value="success">Success</option>
            <option value="failure">Failure</option>
          </select>

          <div>
            <label className="block text-xs text-gray-500 mb-1">Start Date</label>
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
            <label className="block text-xs text-gray-500 mb-1">End Date</label>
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
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Administrator</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Action</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Target</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Status</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase">Date</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-gray-200">
              {loading ? (
                <tr>
                  <td colSpan={5} className="px-6 py-10 text-center text-sm text-gray-500">
                    Loading audit logs...
                  </td>
                </tr>
              ) : logs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-10 text-center text-sm text-gray-500">
                    <ClipboardList className="mx-auto mb-2 text-gray-400" size={28} />
                    No audit records found.
                  </td>
                </tr>
              ) : (
                logs.map((log) => (
                  <tr key={log._id} className="hover:bg-gray-50">
                    <td className="px-6 py-4">
                      <p className="text-sm font-medium text-gray-900">
                        {log.adminId?.fullName || 'Unknown administrator'}
                      </p>
                      <p className="text-xs text-gray-500">
                        {log.adminId?.email || ''}
                      </p>
                    </td>

                    <td className="px-6 py-4 text-sm text-gray-900">
                      {formatAction(log.action)}
                    </td>

                    <td className="px-6 py-4">
                      <p className="text-sm text-gray-900 capitalize">
                        {log.targetType?.replace(/_/g, ' ')}
                      </p>
                      <p className="text-xs text-gray-500 break-all">
                        {log.targetId || 'No target ID'}
                      </p>
                    </td>

                    <td className="px-6 py-4">
                      <span className={`px-2 py-1 text-xs font-medium rounded-full ${getStatusStyle(log.status)}`}>
                        {log.status}
                      </span>
                    </td>

                    <td className="px-6 py-4 text-sm text-gray-500 whitespace-nowrap">
                      {formatDate(log.createdAt)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="px-6 py-4 border-t border-gray-200 flex items-center justify-between">
          <p className="text-sm text-gray-500">
            Page {page} of {totalPages}
          </p>

          <div className="flex gap-2">
            <button
              onClick={() => setPage((current) => Math.max(1, current - 1))}
              disabled={page === 1 || loading}
              className="px-3 py-1 text-sm border border-gray-300 rounded-lg disabled:opacity-50"
            >
              Previous
            </button>

            <button
              onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
              disabled={page >= totalPages || loading}
              className="px-3 py-1 text-sm border border-gray-300 rounded-lg disabled:opacity-50"
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AdminAuditLogs;

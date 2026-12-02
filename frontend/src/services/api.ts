import { PricingTier, SystemSettings, WalletBalanceResponse, WalletTransaction, SupportTicket, SupportMessage } from '../types';

export interface ServerNotification {
  id: string;
  userId: string;
  title: string;
  message: string;
  type: 'system' | 'wallet' | 'warning' | 'security' | 'otp';
  actionUrl?: string | null;
  actionLabel?: string | null;
  isRead: boolean;
  isDismissed: boolean;
  metadata?: any;
  createdAt: string;
}

const API_BASE = import.meta.env.VITE_API_URL || 'https://apinexusotp.vercel.app/api/v1';

export class ApiClient {
  private static getToken(): string | null {
    return localStorage.getItem('nexus_auth_token');
  }

  public static setToken(token: string) {
    localStorage.setItem('nexus_auth_token', token);
  }

  public static clearToken() {
    localStorage.removeItem('nexus_auth_token');
  }

  private static async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const token = this.getToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(options.headers as Record<string, string> || {}),
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const response = await fetch(`${API_BASE}${endpoint}`, {
      ...options,
      headers,
    });

    const data = await response.json();

    if (!response.ok) {
      const error: any = new Error(data.message || 'API request failed');
      error.data = data;
      error.suspendReason = data.suspendReason;
      error.errorCode = data.error_code;
      throw error;
    }

    return data;
  }

  // Authentication
  public static login(email: string, password: string) {
    return this.request<{ success: boolean; token: string; user: any }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  }

  public static register(fullName: string, email: string, password: string, companyName?: string, inviteToken?: string) {
    return this.request<{ success: boolean; token: string; user: any }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ fullName, email, password, companyName, ...(inviteToken ? { inviteToken } : {}) }),
    });
  }

  public static forgotPassword(email: string) {
    return this.request<{ success: boolean; message: string }>('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  }

  public static resetPassword(token: string, password: string) {
    return this.request<{ success: boolean; message: string }>('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, password }),
    });
  }

  public static verifyResetToken(token: string) {
    return this.request<{ success: boolean; valid: boolean; reason?: 'invalid' | 'used' | 'expired' | 'superseded'; message: string }>(
      `/auth/verify-reset-token?token=${encodeURIComponent(token)}`
    );
  }

  public static getMe() {
    return this.request<{ success: boolean; user: any }>('/auth/me');
  }

  public static getPlatformStatus() {
    return this.request<{
      success: boolean;
      maintenanceMode: boolean;
      maintenanceMessage: string;
      registrationMode: 'open' | 'closed' | 'invite_only';
      inviteMessage: string;
    }>('/admin/platform-status');
  }

  public static submitInviteRequest(data: { fullName: string; email: string; company?: string; reason?: string }) {
    return this.request<{ success: boolean; message: string }>('/auth/invite-request', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static verifyInviteToken(token: string) {
    return this.request<{
      success: boolean;
      invite?: {
        fullName: string;
        email: string;
        company?: string;
      };
      message?: string;
    }>(`/auth/invite-verify?token=${encodeURIComponent(token)}`);
  }

  public static getPlatformControls() {
    return this.request<{
      success: boolean;
      maintenanceMode: boolean;
      maintenanceMessage: string;
      registrationMode: 'open' | 'closed' | 'invite_only';
      inviteMessage: string;
    }>('/admin/platform-controls');
  }

  public static updatePlatformControls(data: {
    maintenanceMode?: boolean;
    maintenanceMessage?: string;
    registrationMode?: 'open' | 'closed' | 'invite_only';
    inviteMessage?: string;
  }) {
    return this.request<{ success: boolean; message: string }>('/admin/platform-controls', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  public static getInviteRequests(status?: string) {
    const q = status ? `?status=${status}` : '';
    return this.request<{ success: boolean; requests: any[] }>(`/admin/invite-requests${q}`);
  }

  public static reviewInviteRequest(id: string, action: 'approved' | 'rejected') {
    return this.request<{ success: boolean; message: string }>(`/admin/invite-requests/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ action }),
    });
  }

  public static deleteInviteRequest(id: string) {
    return this.request<{ success: boolean; message: string }>(`/admin/invite-requests/${id}`, {
      method: 'DELETE',
    });
  }

  public static resendInviteEmail(id: string) {
    return this.request<{ success: boolean; message: string }>(`/admin/invite-requests/${id}/resend`, {
      method: 'POST',
    });
  }

  // Wallet
  public static getWalletBalance() {
    return this.request<{
      success: boolean;
      balance: number;
      currency: string;
      otpRate: number;
      activeTier: string;
      tierName?: string;
      highestTopup: number;
      nextTier?: {
        otpPrice: number;
        minTopup: number;
        amountRequired: number;
        progressPercentage: number;
        tierName: string;
      } | null;
    }>('/wallet/balance');
  }

  public static getWalletLedger(page = 1, limit = 15) {
    return this.request<{ success: boolean; data: WalletTransaction[]; pagination: any }>(`/wallet/ledger?page=${page}&limit=${limit}`);
  }

  public static createOrder(amount: number) {
    return this.request<{
      success: boolean;
      orderId: string;
      creditAmount: number;
      gstAmount: number;
      serviceFeeAmount?: number;
      totalPayable: number;
      amount: number;
      amountInPaise: number;
      keyId: string;
      targetTier?: {
        id: string;
        name: string;
        otpPrice: number;
        label: string;
      };
    }>('/wallet/create-order', {
      method: 'POST',
      body: JSON.stringify({ amount }),
    });
  }

  public static verifyPayment(razorpayOrderId: string, razorpayPaymentId: string, razorpaySignature: string) {
    return this.request<{
      success: boolean;
      message: string;
      newBalance: number;
      creditedAmount: number;
      totalPaid: number;
      applicableRate?: number;
    }>('/wallet/verify-payment', {
      method: 'POST',
      body: JSON.stringify({ razorpayOrderId, razorpayPaymentId, razorpaySignature }),
    });
  }

  // Transactions & Analytics
  public static getTransactions(page = 1, limit = 15, status = 'ALL', search = '') {
    return this.request<{ success: boolean; data: any[]; pagination: any }>(
      `/otp/transactions?page=${page}&limit=${limit}&status=${encodeURIComponent(status)}&search=${encodeURIComponent(search)}`
    );
  }

  public static getAnalytics() {
    return this.request<{ success: boolean; stats: any; trend: any[] }>('/otp/analytics');
  }

  public static getPublicPricing() {
    return this.request<{ success: boolean; pricing: any; tiers?: PricingTier[]; settings?: SystemSettings }>('/pricing');
  }

  // API Keys
  public static listApiKeys() {
    return this.request<{ success: boolean; keys: any[] }>('/api-keys');
  }

  public static createApiKey(name: string, rateLimitPerMin = 120) {
    return this.request<{ success: boolean; message: string; apiKey: any }>('/api-keys', {
      method: 'POST',
      body: JSON.stringify({ name, rateLimitPerMin }),
    });
  }

  public static revokeApiKey(id: string) {
    return this.request<{ success: boolean; message: string }>(`/api-keys/${id}`, {
      method: 'DELETE',
    });
  }

  public static revealApiKey(id: string, password: string) {
    return this.request<{ success: boolean; message: string; apiKey: any }>(`/api-keys/${id}/reveal`, {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
  }

  // Server-driven dynamic notifications
  public static getNotifications(limit = 30, offset = 0) {
    return this.request<{
      success: boolean;
      data: ServerNotification[];
      unreadCount: number;
      total: number;
    }>(`/notifications?limit=${limit}&offset=${offset}`);
  }

  public static markNotificationRead(id: string) {
    return this.request<{ success: boolean; message: string }>(`/notifications/${id}/read`, {
      method: 'PATCH',
    });
  }

  public static markAllNotificationsRead() {
    return this.request<{ success: boolean; message: string; markedCount: number }>('/notifications/read-all', {
      method: 'POST',
    });
  }

  public static dismissNotification(id: string) {
    return this.request<{ success: boolean; message: string }>(`/notifications/${id}`, {
      method: 'DELETE',
    });
  }

  public static dismissAllNotifications() {
    return this.request<{ success: boolean; message: string; clearedCount: number }>('/notifications', {
      method: 'DELETE',
    });
  }

  // Direct Developer API Call (for Playground in frontend)
  public static testSendOTP(apiKey: string, phone: string, otp: string) {
    return fetch(`${API_BASE}/otp/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ phone, otp }),
    }).then(async (res) => {
      const data = await res.json();
      return { status: res.status, data };
    });
  }

  // Admin API
  public static getAdminOverview() {
    return this.request<{ success: boolean; stats: any }>('/admin/overview');
  }

  public static checkFast2smsFloat(force = true) {
    return this.request<{ success: boolean; message: string; data: any }>('/admin/check-fast2sms-float', {
      method: 'POST',
      body: JSON.stringify({ force }),
    });
  }

  public static listUsers(page = 1, limit = 20, search = '') {
    return this.request<{ success: boolean; users: any[]; total: number }>(`/admin/users?page=${page}&limit=${limit}&search=${encodeURIComponent(search)}`);
  }

  public static toggleUserStatus(userId: string, status: 'active' | 'suspended', suspendReason?: string) {
    return this.request<{ success: boolean; message: string }>('/admin/users/status', {
      method: 'POST',
      body: JSON.stringify({ userId, status, suspendReason }),
    });
  }

  public static getPricing() {
    return this.request<{ success: boolean; pricing: any }>('/admin/pricing');
  }

  public static updatePricing(providerBaseCost: number, gstPercentage: number, serviceChargePercentage: number) {
    return this.request<{ success: boolean; message: string; pricing: any }>('/admin/pricing', {
      method: 'POST',
      body: JSON.stringify({ providerBaseCost, gstPercentage, serviceChargePercentage }),
    });
  }

  // Admin Tier & Settings API
  public static listAdminPricingTiers() {
    return this.request<{ success: boolean; tiers: PricingTier[]; settings: SystemSettings }>('/admin/pricing-tiers');
  }

  public static createAdminPricingTier(tier: {
    minTopup: number;
    maxTopup: number | null;
    otpPrice: number;
    gstPercentage?: number;
    isActive?: boolean;
  }) {
    return this.request<{ success: boolean; message: string; tier: PricingTier }>('/admin/pricing-tiers', {
      method: 'POST',
      body: JSON.stringify(tier),
    });
  }

  public static updateAdminPricingTier(id: string, tier: {
    minTopup: number;
    maxTopup: number | null;
    otpPrice: number;
    gstPercentage: number;
    isActive: boolean;
  }) {
    return this.request<{ success: boolean; message: string; tier: PricingTier }>(`/admin/pricing-tiers/${id}`, {
      method: 'PUT',
      body: JSON.stringify(tier),
    });
  }

  public static deleteAdminPricingTier(id: string) {
    return this.request<{ success: boolean; message: string }>(`/admin/pricing-tiers/${id}`, {
      method: 'DELETE',
    });
  }

  public static toggleAdminPricingTier(id: string, isActive: boolean) {
    return this.request<{ success: boolean; message: string }>(`/admin/pricing-tiers/${id}/toggle`, {
      method: 'PATCH',
      body: JSON.stringify({ isActive }),
    });
  }

  public static getAdminSettings() {
    return this.request<{ success: boolean; settings: SystemSettings }>('/admin/settings');
  }

  public static updateAdminSettings(minTopup: number, defaultGst: number, defaultServiceFee?: number) {
    return this.request<{ success: boolean; message: string; settings: SystemSettings }>('/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({ minTopup, defaultGst, defaultServiceFee }),
    });
  }

  public static manualWalletAdjustment(targetUserId: string, amount: number, reason: string) {
    return this.request<{ success: boolean; message: string; newBalance: number }>('/admin/wallet/adjust', {
      method: 'POST',
      body: JSON.stringify({ targetUserId, amount, reason }),
    });
  }

  public static setUserTier(userId: string, tierId: string, otpRate: number, reason: string) {
    return this.request<{ success: boolean; message: string; data: any }>('/admin/users/tier', {
      method: 'POST',
      body: JSON.stringify({ userId, tierId, otpRate, reason }),
    });
  }

  public static getAdminGlobalLedger(page = 1, limit = 25, filter = 'ALL', search = '') {
    const params = new URLSearchParams({
      page: page.toString(),
      limit: limit.toString(),
      filter,
      search,
    });
    return this.request<{
      success: boolean;
      data: any[];
      pagination: { page: number; limit: number; total: number; totalPages: number };
    }>(`/admin/ledger?${params.toString()}`);
  }

  public static getAuditLogs() {
    return this.request<{ success: boolean; logs: any[] }>('/admin/audit-logs');
  }

  // Support & Real-time Chat
  public static createSupportTicket(data: { subject: string; message: string; category?: string; priority?: string }) {
    return this.request<{ success: boolean; message: string; data: { ticket: SupportTicket; message: SupportMessage } }>('/support/tickets', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  public static listSupportTickets(params?: { status?: string; search?: string; page?: number; limit?: number }) {
    const searchParams = new URLSearchParams();
    if (params?.status) searchParams.append('status', params.status);
    if (params?.search) searchParams.append('search', params.search);
    if (params?.page) searchParams.append('page', params.page.toString());
    if (params?.limit) searchParams.append('limit', params.limit.toString());
    const query = searchParams.toString();
    return this.request<{ success: boolean; data: SupportTicket[]; total: number; page: number; limit: number }>(`/support/tickets${query ? `?${query}` : ''}`);
  }

  public static getSupportTicket(ticketId: string) {
    return this.request<{ success: boolean; data: { ticket: SupportTicket; messages: SupportMessage[] } }>(`/support/tickets/${ticketId}`);
  }

  public static sendSupportMessage(ticketId: string, message: string) {
    return this.request<{ success: boolean; message: string; data: SupportMessage }>(`/support/tickets/${ticketId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    });
  }

  public static async updateSupportTicketStatus(ticketId: string, status: string) {
    try {
      return await this.request<{ success: boolean; message: string; data: SupportTicket }>(`/support/tickets/${ticketId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
    } catch (patchErr) {
      // Fallback to POST in case older proxies or CORS preflights reject PATCH
      return await this.request<{ success: boolean; message: string; data: SupportTicket }>(`/support/tickets/${ticketId}/status`, {
        method: 'POST',
        body: JSON.stringify({ status }),
      });
    }
  }
}

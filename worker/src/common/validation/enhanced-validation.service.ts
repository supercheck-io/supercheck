import { Injectable, Logger } from '@nestjs/common';
import {
  isPrivateHost,
  isPrivateOrReservedAddress,
} from '../utils/url-validator';

export interface ValidationResult {
  valid: boolean;
  error?: string;
  sanitized?: string;
}

export interface SecurityConfig {
  allowInternalTargets?: boolean;
  maxStringLength?: number;
  allowedProtocols?: string[];
  requiredTlsVersion?: string;
}

@Injectable()
export class EnhancedValidationService {
  private readonly logger = new Logger(EnhancedValidationService.name);

  // 🔴 CRITICAL: Comprehensive input validation and sanitization

  /**
   * Validates and sanitizes URLs with comprehensive security checks
   */
  validateAndSanitizeUrl(
    url: string,
    config: SecurityConfig = {},
  ): ValidationResult {
    try {
      if (!url || typeof url !== 'string') {
        return { valid: false, error: 'URL must be a non-empty string' };
      }

      // Trim only: paths, queries and signatures can be case-sensitive; URL parsing lowercases the host for the checks below.
      const sanitized = url.trim();

      if (sanitized.length > (config.maxStringLength || 2048)) {
        return { valid: false, error: 'URL exceeds maximum allowed length' };
      }

      // Validate URL format
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(sanitized);
      } catch {
        return { valid: false, error: 'Invalid URL format' };
      }

      // Protocol validation
      const allowedProtocols = config.allowedProtocols || ['http:', 'https:'];
      if (!allowedProtocols.includes(parsedUrl.protocol)) {
        return {
          valid: false,
          error: `Only ${allowedProtocols.join(', ')} protocols are allowed`,
        };
      }

      // Judged on the parsed host only, as the app does; the pinned resolver vets the addresses behind a name.
      if (
        !config.allowInternalTargets &&
        isPrivateHost(parsedUrl.hostname.toLowerCase().replace(/\.$/, ''))
      ) {
        return {
          valid: false,
          error: 'Access to internal/private addresses is not allowed',
        };
      }

      return { valid: true, sanitized };
    } catch (error) {
      this.logger.error('URL validation error:', error);
      return { valid: false, error: 'URL validation failed' };
    }
  }

  /**
   * Validates and sanitizes hostnames/IPs with enhanced security
   */
  validateAndSanitizeHostname(
    hostname: string,
    config: SecurityConfig = {},
  ): ValidationResult {
    try {
      if (!hostname || typeof hostname !== 'string') {
        return { valid: false, error: 'Hostname must be a non-empty string' };
      }

      // Sanitize: Remove leading/trailing whitespace
      const sanitized = hostname.trim();

      if (sanitized.length === 0 || sanitized.length > 253) {
        return {
          valid: false,
          error: 'Hostname must be between 1 and 253 characters',
        };
      }

      // Enhanced command injection prevention
      const dangerousPatterns = [
        /[;&|`$(){}[\]<>'"\\]/, // Command injection characters
        /\s/, // No whitespace allowed
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u001f]/, // Control characters
        /[\u007f-\u009f]/, // Extended control characters
        /^-/, // Leading dash (can be dangerous in commands)
        /\.\./, // Path traversal
        /[%#]/, // URL encoding attempts
      ];

      if (dangerousPatterns.some((pattern) => pattern.test(sanitized))) {
        return {
          valid: false,
          error: 'Hostname contains invalid or dangerous characters',
        };
      }

      // Validate IPv4
      const ipv4Regex = /^(\d{1,3}\.){3}\d{1,3}$/;
      if (ipv4Regex.test(sanitized)) {
        const result = this.validateIPv4(sanitized, config);
        if (!result.valid) return result;
      }
      // Validate IPv6
      else if (sanitized.includes(':')) {
        const result = this.validateIPv6(sanitized, config);
        if (!result.valid) return result;
      }
      // Validate hostname
      else {
        const hostnameRegex =
          /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
        if (!hostnameRegex.test(sanitized)) {
          return { valid: false, error: 'Invalid hostname format' };
        }

        // Check for suspicious TLDs or patterns
        const suspiciousTlds = ['.local', '.localhost', '.test', '.invalid'];
        if (suspiciousTlds.some((tld) => sanitized.endsWith(tld))) {
          if (!config.allowInternalTargets) {
            return {
              valid: false,
              error: 'Access to local/test domains is not allowed',
            };
          }
        }
      }

      return { valid: true, sanitized };
    } catch (error) {
      this.logger.error('Hostname validation error:', error);
      return { valid: false, error: 'Hostname validation failed' };
    }
  }

  /**
   * Validates IPv4 addresses with private range checks
   */
  private validateIPv4(ip: string, config: SecurityConfig): ValidationResult {
    const octets = ip.split('.');

    for (const octet of octets) {
      const num = parseInt(octet, 10);
      if (num < 0 || num > 255 || octet !== num.toString()) {
        return { valid: false, error: 'Invalid IPv4 address format' };
      }
    }

    // Check for private/internal ranges
    if (!config.allowInternalTargets && this.isPrivateIP(ip)) {
      return {
        valid: false,
        error: 'Access to private IP ranges is not allowed',
      };
    }

    return { valid: true, sanitized: ip };
  }

  /**
   * Validates IPv6 addresses
   */
  private validateIPv6(ip: string, config: SecurityConfig): ValidationResult {
    // Basic IPv6 validation
    const ipv6Regex = /^([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$|^::1$|^::$/;
    const ipv6CompressedRegex =
      /^([0-9a-fA-F]{1,4}:)*::([0-9a-fA-F]{1,4}:)*[0-9a-fA-F]{1,4}$/;

    if (!ipv6Regex.test(ip) && !ipv6CompressedRegex.test(ip)) {
      return { valid: false, error: 'Invalid IPv6 address format' };
    }

    // Check for localhost and private ranges
    if (!config.allowInternalTargets) {
      if (
        ip === '::1' ||
        ip.startsWith('fe80:') ||
        ip.startsWith('fc00:') ||
        ip.startsWith('fd00:')
      ) {
        return {
          valid: false,
          error: 'Access to private IPv6 ranges is not allowed',
        };
      }
    }

    return { valid: true, sanitized: ip };
  }

  /**
   * Check if IP address is in private/internal ranges
   * SECURITY: Includes all ranges that could be used for SSRF attacks
   */
  private isPrivateIP(ip: string): boolean {
    return isPrivateOrReservedAddress(ip);
  }

  /**
   * Validates port numbers with comprehensive checks
   */
  validatePort(port: number | string): ValidationResult {
    try {
      const portNum = typeof port === 'string' ? parseInt(port, 10) : port;

      if (isNaN(portNum) || portNum < 1 || portNum > 65535) {
        return {
          valid: false,
          error: 'Port must be a number between 1 and 65535',
        };
      }

      // Check for well-known dangerous ports
      const restrictedPorts = [
        22, // SSH
        23, // Telnet
        135, // RPC
        139, // NetBIOS
        445, // SMB
        1433, // SQL Server
        3306, // MySQL
        3389, // RDP
        5432, // PostgreSQL
        5984, // CouchDB
        6379, // Redis
        11211, // Memcached
        27017, // MongoDB
      ];

      // Warn about potentially dangerous ports (but don't block)
      if (restrictedPorts.includes(portNum)) {
        this.logger.warn(`Monitoring potentially sensitive port: ${portNum}`);
      }

      return { valid: true, sanitized: portNum.toString() };
    } catch {
      return { valid: false, error: 'Invalid port format' };
    }
  }

  /**
   * Validates and sanitizes configuration values
   */
  validateConfiguration(config: Record<string, unknown>): ValidationResult {
    try {
      if (!config || typeof config !== 'object') {
        return { valid: false, error: 'Configuration must be an object' };
      }

      // Validate timeout values
      if (config.timeoutSeconds !== undefined) {
        const rawTimeout = config.timeoutSeconds;
        const timeout = parseInt(
          typeof rawTimeout === 'number'
            ? rawTimeout.toString()
            : typeof rawTimeout === 'string'
              ? rawTimeout
              : '',
          10,
        );
        // The app stores 1-3600 (older monitors may hold more than 300); the check itself is capped at 300 s.
        if (isNaN(timeout) || timeout < 1 || timeout > 3600) {
          return {
            valid: false,
            error: 'Timeout must be between 1 and 3600 seconds',
          };
        }
      }

      // Validate status codes
      // Blank or null means the default (2xx), as the check itself treats it.
      if (
        config.expectedStatusCodes != null &&
        !(
          typeof config.expectedStatusCodes === 'string' &&
          config.expectedStatusCodes.trim() === ''
        )
      ) {
        const rawCodes = config.expectedStatusCodes;
        const result = this.validateStatusCodes(
          typeof rawCodes === 'string' ? rawCodes : '',
        );
        if (!result.valid) return result;
      }

      // Validate headers (if present; the app stores null as "none")
      if (config.headers != null) {
        const result = this.validateHeaders(
          config.headers as Record<string, unknown>,
        );
        if (!result.valid) return result;
      }

      // Validate method
      if (config.method != null) {
        const allowedMethods = [
          'GET',
          'POST',
          'PUT',
          'DELETE',
          'PATCH',
          'HEAD',
          'OPTIONS',
        ];
        // Same reading as the check: blank means GET, and case does not matter.
        const method =
          typeof config.method === 'string'
            ? (config.method || 'GET').toUpperCase()
            : '';
        if (!allowedMethods.includes(method)) {
          return {
            valid: false,
            error: `HTTP method must be one of: ${allowedMethods.join(', ')}`,
          };
        }
      }

      return { valid: true };
    } catch (error) {
      this.logger.error('Configuration validation error:', error);
      return { valid: false, error: 'Configuration validation failed' };
    }
  }

  /**
   * Validates status codes format
   */
  private validateStatusCodes(codes: string): ValidationResult {
    try {
      if (typeof codes !== 'string' || codes.trim().length === 0) {
        return {
          valid: false,
          error: 'Status codes must be a non-empty string',
        };
      }

      // Lower-cased like isExpectedStatus and the app's validator, which accept "2XX".
      const parts = codes.split(',').map((part) => part.trim().toLowerCase());

      for (const part of parts) {
        // Range format (e.g., "200-299")
        if (part.includes('-')) {
          const [min, max] = part.split('-').map(Number);
          if (isNaN(min) || isNaN(max) || min < 100 || max > 599 || min > max) {
            return {
              valid: false,
              error: `Invalid status code range: ${part}`,
            };
          }
        }
        // Wildcard format (e.g., "2xx")
        else if (part.endsWith('xx')) {
          const prefix = parseInt(part.charAt(0));
          if (isNaN(prefix) || prefix < 1 || prefix > 5) {
            return {
              valid: false,
              error: `Invalid status code wildcard: ${part}`,
            };
          }
        }
        // Specific code (e.g., "200")
        else {
          const code = parseInt(part);
          if (isNaN(code) || code < 100 || code > 599) {
            return {
              valid: false,
              error: `Invalid status code: ${part}`,
            };
          }
        }
      }

      return { valid: true };
    } catch {
      return { valid: false, error: 'Status code validation failed' };
    }
  }

  /**
   * Validates HTTP headers
   */
  private validateHeaders(headers: Record<string, unknown>): ValidationResult {
    try {
      if (typeof headers !== 'object' || headers === null) {
        return { valid: false, error: 'Headers must be an object' };
      }

      // Check for dangerous headers
      const dangerousHeaders = [
        'host',
        'authorization',
        'cookie',
        'set-cookie',
        'x-forwarded-for',
        'x-real-ip',
        'x-forwarded-host',
      ];

      for (const [key, value] of Object.entries(headers)) {
        // The app stores numeric header values too; the HTTP client sends them as text.
        if (
          typeof key !== 'string' ||
          !(
            typeof value === 'string' ||
            (typeof value === 'number' && Number.isFinite(value))
          )
        ) {
          return {
            valid: false,
            error: 'Header keys and values must be strings',
          };
        }

        // Check for suspicious header names
        if (dangerousHeaders.includes(key.toLowerCase())) {
          this.logger.warn(`Potentially dangerous header detected: ${key}`);
        }

        // Validate header value length
        if (String(value).length > 8192) {
          return {
            valid: false,
            error: `Header value too long: ${key}`,
          };
        }

        // Check for control characters
        // eslint-disable-next-line no-control-regex
        if (/[\u0000-\u001f\u007f]/.test(String(value))) {
          return {
            valid: false,
            error: `Header contains control characters: ${key}`,
          };
        }
      }

      return { valid: true };
    } catch {
      return { valid: false, error: 'Header validation failed' };
    }
  }
}

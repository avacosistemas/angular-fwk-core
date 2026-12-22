import { Injectable, Inject, Injector, NgZone } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Router } from '@angular/router';
import { MatDialog } from '@angular/material/dialog';
import { Observable, of, BehaviorSubject, throwError, catchError, tap, finalize, filter, take, map, shareReplay, switchMap } from 'rxjs';
import { User } from './user.types';
import { UserService } from './user.service';
import { AbstractAuthService, SignInData } from './abstract-auth.service';
import { I18nService } from '../services/i18n-service/i18n.service';
import { NotificationService } from '../services/notification/notification.service';
import { FWK_CONFIG, FwkConfig } from '../model/fwk-config';
import { AuthUtils } from './auth.utils';
import { extractApiErrorMessage } from '../utils/error-utils';
import { formatImageSrc } from '../utils/image-utils';
import { ReauthModalComponent } from './components/reauth-modal/reauth-modal.component';

declare var grecaptcha: any;

@Injectable({ providedIn: 'root' })
export class AuthService implements AbstractAuthService {
    private _authenticated: BehaviorSubject<boolean> = new BehaviorSubject<boolean>(false);
    private _userPermissions: Set<string> = new Set<string>();
    private _checkRequest$: Observable<boolean> | null = null;

    private isRefreshing = false;
    private isReauthModalOpen = false;
    private refreshTokenSubject: BehaviorSubject<any> = new BehaviorSubject<any>(null);
    private _refreshTimeout: any;

    private readonly TOKEN_KEY: string;
    private readonly USER_DATA_KEY: string;

    constructor(
        private _httpClient: HttpClient,
        private _router: Router,
        private _userService: UserService,
        private _i18nService: I18nService,
        private _notificationService: NotificationService,
        private _injector: Injector,
        private _ngZone: NgZone,
        @Inject(FWK_CONFIG) private _fwkConfig: FwkConfig
    ) {
        this.TOKEN_KEY = (this._fwkConfig.appId || 'app') + '_accessToken';
        this.USER_DATA_KEY = (this._fwkConfig.appId || 'app') + '_currentUser';
        this.initStorageListener();
    }

    private initStorageListener(): void {
        if (typeof window === 'undefined') return;

        window.addEventListener('storage', (event: StorageEvent) => {
            if (event.key === this.TOKEN_KEY) {
                if (!event.newValue) {
                    this._ngZone.run(() => {
                        this.clearRefreshTimeout();
                        this._authenticated.next(false);
                        this._userService.user = { id: '', name: '', email: '' };
                        this._userPermissions.clear();
                        try {
                            const dialog = this._injector.get(MatDialog);
                            dialog.closeAll();
                        } catch (e) {}
                        const currentUrl = this._router.url;
                        const hasValidPath = currentUrl && currentUrl !== '/' && !currentUrl.startsWith('/sign-in') && !currentUrl.startsWith('/sign-out');
                        const targetUrl = hasValidPath
                            ? `/sign-in?redirectURL=${encodeURIComponent(currentUrl)}`
                            : (this._fwkConfig?.routing?.redirectOnLogout || '/sign-in');
                        this._router.navigateByUrl(targetUrl);
                    });
                } else if (event.newValue && event.newValue !== event.oldValue) {
                    this._ngZone.run(() => {
                        this.check().subscribe();
                    });
                }
            }
        });
    }

    get authenticated$(): Observable<boolean> { return this._authenticated.asObservable(); }
    get user(): User | null { return this._userService.userValue; }

    signIn(credentials: SignInData): Observable<any> {
        const signInUrl = this._fwkConfig.auth?.signIn;
        if (!signInUrl) {
            const errorMsg = 'No se ha configurado la URL de autenticación (auth.signIn).';
            console.error(errorMsg, this._fwkConfig);
            return throwError(() => ({ message: errorMsg, userMessage: errorMsg }));
        }

        return this._httpClient.post(signInUrl, credentials, { responseType: 'json' }).pipe(
            tap((responseFromApi: any) => {
                if (responseFromApi && responseFromApi.ok === false) {
                    const errorMsg = this.extractErrorMessage(responseFromApi);
                    const fallbackMsg = this._i18nService.getDictionary('fwk')?.translate?.('sign_in_error_message') ?? 'sign_in_error_message';
                    const finalMsg = errorMsg || fallbackMsg;
                    this._notificationService.notifyError(finalMsg);
                    throw {
                        error: responseFromApi,
                        userMessage: finalMsg,
                        message: finalMsg
                    };
                }
                this.handleAuthenticationSuccess(responseFromApi, credentials.username);
            }),
            catchError((error) => {
                const errPayload = error?.error?.data || error?.error;
                const tokenCandidate = errPayload?.token || errPayload?.data?.token;
                if (error.status === 409 && errPayload && tokenCandidate && errPayload.passwordExpired) {
                    this.handleAuthenticationSuccess(errPayload, credentials.username);
                    return of(errPayload);
                }
                return this.handleGenericAuthError(error, 'sign_in_error_message');
            })
        );
    }

    signOut(redirectToSignIn: boolean = false): Observable<any> {
        this.clearRefreshTimeout();
        this.clearLocalStorageAndState();
        try {
            const dialog = this._injector.get(MatDialog);
            dialog.closeAll();
        } catch (e) {}
        if (redirectToSignIn) {
            const currentUrl = this._router.url;
            const hasValidPath = currentUrl && currentUrl !== '/' && !currentUrl.startsWith('/sign-in') && !currentUrl.startsWith('/sign-out');
            const targetUrl = hasValidPath
                ? `/sign-in?redirectURL=${encodeURIComponent(currentUrl)}`
                : (this._fwkConfig?.routing?.redirectOnLogout || '/sign-in');
            this._router.navigateByUrl(targetUrl);
        }
        return of(true);
    }

    check(): Observable<boolean> {
        if (this._checkRequest$) {
            return this._checkRequest$;
        }

        const token = this.getToken();

        if (!token) {
            this.signOut();
            return of(false);
        }

        if (AuthUtils.isTokenExpired(token, 60)) {
            this._checkRequest$ = this.refreshToken().pipe(
                map(() => {
                    this.ensureUserState();
                    return true;
                }),
                catchError(() => {
                    this.signOut();
                    return of(false);
                }),
                shareReplay(1),
                finalize(() => {
                    this._checkRequest$ = null;
                })
            );
            return this._checkRequest$;
        }

        this.ensureUserState();
        if (!this._authenticated.value) {
            this._authenticated.next(true);
        }
        this.scheduleTokenRenewal(token);
        return of(true);
    }

    private ensureUserState(): void {
        if (!this._userService.userValue) {
            const storedUser = this.getUserFromLocalStorage();
            if (storedUser) {
                this._userPermissions = new Set(storedUser.permisos ?? []);
                this._userService.user = storedUser;
            }
        }
    }

    refreshToken(): Observable<any> {
        if (this.isRefreshing) {
            return this.refreshTokenSubject.pipe(
                filter(token => token !== null),
                take(1)
            );
        } else {
            this.isRefreshing = true;
            this.refreshTokenSubject.next(null);

            const refreshUrl = this._fwkConfig.auth!.refreshToken!;
            const token = this.getToken();
            let headers = new HttpHeaders();
            if (token) {
                headers = headers.set('Authorization', `Bearer ${token}`);
            }

            return this._httpClient.post<any>(refreshUrl, null, { headers }).pipe(
                tap((response: any) => {
                    if (response && response.ok === false) {
                        throw response;
                    }
                    const data = (response && response.data !== undefined && response.data !== null && typeof response.data === 'object' && !Array.isArray(response.data))
                        ? response.data
                        : response;
                    this.handleAuthenticationSuccess(response);
                    this.refreshTokenSubject.next(data.token || token);
                }),
                catchError((error) => {
                    this.triggerReauthModalOrLogout(error);
                    return throwError(() => error);
                }),
                finalize(() => {
                    this.isRefreshing = false;
                })
            );
        }
    }

    private triggerReauthModalOrLogout(error: any): void {
        if (this.isReauthModalOpen) return;
        this.isReauthModalOpen = true;

        try {
            const dialog = this._injector.get(MatDialog);
            const dialogRef = dialog.open(ReauthModalComponent, {
                width: '440px',
                maxWidth: '95vw',
                disableClose: false,
                panelClass: 'control-mat-dialog'
            });

            dialogRef.afterClosed().subscribe((result: any) => {
                this.isReauthModalOpen = false;
                if (result && result.success) {
                    window.location.reload();
                } else {
                    this.signOut().subscribe(() => {
                        this._router.navigate(['/sign-in']);
                    });
                }
            });
        } catch (e) {
            this.isReauthModalOpen = false;
            this.signOut().subscribe(() => {
                this._router.navigate(['/sign-in']);
            });
        }
    }

    hasPermission(permission?: string): boolean {
        if (!this._fwkConfig.security) {
            return true;
        }
        if (!permission) {
            return true;
        }
        return this._userPermissions.has(permission);
    }

    forgotPassword(email: string): Observable<any> {
        return this.getRecaptchaToken('recoverPassword').pipe(
            switchMap((token) => {
                const body = {
                    userOEmail: email,
                    email: email,
                    username: email,
                    captcha: token || '',
                    recaptchaToken: token || ''
                };
                const url = this._fwkConfig.auth!.forgotPassword!;
                if (url.endsWith('.json')) {
                    return this._httpClient.get(url);
                }
                return this._httpClient.post(url, body);
            }),
            tap((response: any) => {
                if (response && (response.success === false || response.ok === false)) {
                    const errorMsg = response.message || response.error || extractApiErrorMessage(response);
                    const fallbackMsg = this._i18nService.translate('forgot_password_error_message');
                    const finalMsg = errorMsg || fallbackMsg;
                    this._notificationService.notifyError(finalMsg);
                    throw {
                        error: response,
                        userMessage: finalMsg,
                        message: finalMsg
                    };
                }
            }),
            catchError((error) => this.handleGenericAuthError(error, 'forgot_password_error_message'))
        );
    }

    private getRecaptchaToken(action: string = 'recoverPassword'): Observable<string> {
        const siteKey = this._fwkConfig.recaptchaSiteKey || this._fwkConfig.auth?.recaptchaSiteKey;
        if (!siteKey || typeof siteKey !== 'string' || siteKey.trim() === '') {
            return of('');
        }

        return new Observable<string>((observer) => {
            const scriptId = 'google-recaptcha-v3-script';
            const executeGrecaptcha = () => {
                if (typeof grecaptcha !== 'undefined' && grecaptcha.ready) {
                    grecaptcha.ready(() => {
                        grecaptcha.execute(siteKey, { action })
                            .then((token: string) => {
                                this._ngZone.run(() => {
                                    observer.next(token || '');
                                    observer.complete();
                                });
                            })
                            .catch((err: any) => {
                                console.error('Error al ejecutar reCAPTCHA:', err);
                                this._ngZone.run(() => {
                                    observer.error(err);
                                });
                            });
                    });
                } else {
                    this._ngZone.run(() => {
                        observer.next('');
                        observer.complete();
                    });
                }
            };

            if (typeof document !== 'undefined' && document.getElementById(scriptId)) {
                executeGrecaptcha();
                return;
            }

            if (typeof document !== 'undefined') {
                const script = document.createElement('script');
                script.id = scriptId;
                script.src = `https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(siteKey)}`;
                script.async = true;
                script.defer = true;
                script.onload = () => executeGrecaptcha();
                script.onerror = (err) => {
                    console.error('Error al cargar script de reCAPTCHA:', err);
                    this._ngZone.run(() => {
                        observer.error(err);
                    });
                };
                document.head.appendChild(script);
            } else {
                this._ngZone.run(() => {
                    observer.next('');
                    observer.complete();
                });
            }
        });
    }

    resetPassword(data: any): Observable<any> {
        const body = typeof data === 'string' ? { pass: data, password: data } : data;
        return this._httpClient.post(this._fwkConfig.auth!.resetPassword!, body).pipe(
            tap((response: any) => {
                if (response && (response.success === false || response.ok === false)) {
                    const errorMsg = response.message || response.error || extractApiErrorMessage(response);
                    const fallbackMsg = this._i18nService.translate('reset_password_error_message');
                    const finalMsg = errorMsg || fallbackMsg;
                    this._notificationService.notifyError(finalMsg);
                    throw {
                        error: response,
                        userMessage: finalMsg,
                        message: finalMsg
                    };
                }
            }),
            catchError((error) => this.handleGenericAuthError(error, 'reset_password_error_message'))
        );
    }

    signUp(data: any): Observable<any> {
        return this._httpClient.post(this._fwkConfig.auth!.signUp!, data).pipe(
            catchError((error) => this.handleGenericAuthError(error, 'generic_error_try_again'))
        );
    }

    unlockSession(data: { email: string; password: string }): Observable<any> {
        return this.signIn({ username: data.email, password: data.password });
    }

    changePassword(data: any): Observable<any> {
        return this._httpClient.post(this._fwkConfig.auth!.changePassword!, data).pipe(
            catchError((error) => this.handleGenericAuthError(error, 'change_password_error_message'))
        );
    }

    private handleGenericAuthError(error: any, fallbackKey: string): Observable<never> {
        if (error && error.userMessage) {
            return throwError(() => error);
        }
        const extractedMsg = this.extractErrorMessage(error);
        const fallbackMsg = this._i18nService.getDictionary('fwk')?.translate?.(fallbackKey)
            || this._i18nService.translate(fallbackKey);
        const finalMsg = extractedMsg || fallbackMsg;

        this._notificationService.notifyError(finalMsg);

        if (typeof error === 'object' && error !== null) {
            error.userMessage = finalMsg;
        } else {
            error = { error, userMessage: finalMsg, message: finalMsg };
        }
        return throwError(() => error);
    }

    private extractErrorMessage(error: any): string | null {
        return extractApiErrorMessage(error);
    }

    private handleAuthenticationSuccess(responseFromApi: any, submittedUsername?: string): void {
        const data = (responseFromApi && responseFromApi.data !== undefined && responseFromApi.data !== null && typeof responseFromApi.data === 'object' && !Array.isArray(responseFromApi.data))
            ? responseFromApi.data
            : responseFromApi;

        const accessToken = data.token || data.accessToken || data.jwt;
        const refreshTokenValue = data.refreshToken || data.refresh_token;

        if (!accessToken || typeof accessToken !== 'string') {
            console.error('La respuesta de la API no contiene un "token" válido.', responseFromApi);
            const errorMsg = this._i18nService.translate('auth_invalid_response');
            console.error(errorMsg, responseFromApi);
            throw new Error(errorMsg);
        }

        const emailNotSpecified = this._i18nService.getDictionary('fwk')?.translate?.('auth_email_not_specified') ?? 'auth_email_not_specified';

        const storedUser = this.getUserFromLocalStorage();

        let permisosProcesados: string[] = [];

        if (data.permissions && Array.isArray(data.permissions)) {
            permisosProcesados = data.permissions.map((p: any) => p.code || p);
        } else if (data.permisos) {
            if (Array.isArray(data.permisos)) {
                permisosProcesados = data.permisos.map((p: any) => typeof p === 'string' ? p : (p.code || p.name || p));
            } else if (typeof data.permisos === 'string') {
                permisosProcesados = data.permisos.split(';').map((p: string) => p.trim());
            }
        }

        if (permisosProcesados.length === 0 && storedUser?.permisos?.length) {
            permisosProcesados = storedUser.permisos;
        }

        const hasExplicitName = data.name != null && data.name !== '';
        const hasUsername = data.username != null && data.username !== '';

        const resolvedUsername = (hasUsername ? data.username : null)
            || (submittedUsername && !submittedUsername.includes('no especificado') ? submittedUsername : null)
            || (accessToken ? this.extractUsernameFromToken(accessToken) : null)
            || storedUser?.username
            || '';

        const resolvedUser = (submittedUsername && !submittedUsername.includes('no especificado'))
            ? submittedUsername
            : (data.user || data.username || storedUser?.user || storedUser?.username || '');

        const displayName = hasExplicitName
            ? data.name
            : resolvedUsername !== ''
                ? resolvedUsername
                : storedUser?.name ?? '';

        const rawPhoto = data.foto ?? data.imagen ?? data.avatar;
        const processedPhoto = formatImageSrc(rawPhoto)
            || (typeof data.avatar === 'string' ? formatImageSrc(data.avatar) : null)
            || (typeof storedUser?.avatar === 'string' ? storedUser.avatar : null)
            || undefined;

        const userForFwk: User = {
            ...(storedUser || {}),
            ...data,
            id: data.guid ?? data.id ?? storedUser?.id ?? '',
            guid: data.guid ?? storedUser?.guid ?? (data.id ? String(data.id) : undefined),
            name: displayName,
            email: data.email || storedUser?.email || emailNotSpecified,
            avatar: processedPhoto,
            status: 'online',
            permisos: permisosProcesados,
            username: resolvedUsername,
            user: resolvedUser,
            passwordExpired: data.passwordExpired !== undefined ? (data.passwordExpired ?? undefined) : storedUser?.passwordExpired
        };

        this.setToken(accessToken);
        this.setUser(userForFwk);

        this._userPermissions = new Set(userForFwk.permisos);
        this._userService.user = userForFwk;
        this._authenticated.next(true);

        this.scheduleTokenRenewal(accessToken);
    }

    private clearLocalStorageAndState(): void {
        localStorage.removeItem(this.TOKEN_KEY);
        localStorage.removeItem(this.USER_DATA_KEY);
        localStorage.removeItem((this._fwkConfig.appId || 'app') + '_accesoExternoMenu');
        this._authenticated.next(false);
        this._userService.user = { id: '', name: '', email: '' };
        this._userPermissions.clear();
    }

    private scheduleTokenRenewal(token: string): void {
        this.clearRefreshTimeout();

        const user = this.getUserFromLocalStorage();
        if (user?.passwordExpired) {
            return;
        }

        const expiryDate = this.getTokenExpirationDate(token);
        if (!expiryDate) {
            return;
        }

        const now = Date.now();
        const expiresAt = expiryDate.valueOf();
        const msUntilExpiry = expiresAt - now;

        if (msUntilExpiry <= 5000) {
            return;
        }

        let refreshDelay = msUntilExpiry - 60000;

        if (refreshDelay <= 0) {
            refreshDelay = msUntilExpiry / 2;
        }

        this._refreshTimeout = setTimeout(() => {
            this.refreshToken().subscribe();
        }, refreshDelay);
    }

    private clearRefreshTimeout(): void {
        if (this._refreshTimeout) {
            clearTimeout(this._refreshTimeout);
            this._refreshTimeout = null;
        }
    }

    private getTokenExpirationDate(token: string): Date | null {
        try {
            const parts = token.split('.');
            if (parts.length !== 3) return null;

            const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
            if (!payload.exp) return null;

            const date = new Date(0);
            date.setUTCSeconds(payload.exp);
            return date;
        } catch (e) {
            return null;
        }
    }

    private extractUsernameFromToken(token: string): string | null {
        try {
            const parts = token.split('.');
            if (parts.length !== 3) return null;

            const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));

            if (payload.ApplicationUserModel) {
                const appUser = JSON.parse(payload.ApplicationUserModel);
                return appUser.username ?? null;
            }

            if (payload.sub) {
                return payload.sub;
            }

            return null;
        } catch (e) {
            return null;
        }
    }

    getToken(): string | null { return localStorage.getItem(this.TOKEN_KEY); }
    private setToken(token: string): void { localStorage.setItem(this.TOKEN_KEY, token); }
    private setUser(user: User): void { localStorage.setItem(this.USER_DATA_KEY, JSON.stringify(user)); }

    getUserFromLocalStorage(): User | null {
        const userData = localStorage.getItem(this.USER_DATA_KEY);
        if (!userData) return null;
        try {
            return JSON.parse(userData);
        } catch (e) {
            console.error('Error al leer datos de usuario de localStorage', e);
            return null;
        }
    }
}
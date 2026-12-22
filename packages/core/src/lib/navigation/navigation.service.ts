import { Inject, Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { from, lastValueFrom, Observable, ReplaySubject, of } from 'rxjs';
import { catchError, filter } from 'rxjs/operators';
import { NavigationEnd, Router } from '@angular/router';
import { FwkNavigationItem, FwkNavigationService } from '../layout/infrastructure/components/navigation';
import { CrudDef } from '../model/component-def/crud-def';
import { ExternalNavigationItem, Navigation, NavigationGroup } from './navigation.types';
import { FWK_CRUD_MODULES_LOADER, FWK_NAVIGATION_GROUPS } from './navigation.tokens';
import { AbstractAuthService } from '../auth/abstract-auth.service';
import { I18nService } from '../services/i18n-service/i18n.service';
import { FWK_CONFIG, FwkConfig } from '../model/fwk-config';

interface ExtendedNavigationItem extends FwkNavigationItem {
    order?: number;
}

interface CachedExternalMenu {
    endpoint: string;
    items: ExternalNavigationItem[];
}

@Injectable({ providedIn: 'root' })
export class NavigationService {
    private _navigation: ReplaySubject<Navigation> = new ReplaySubject<Navigation>(1);
    private fwkConfig = inject<FwkConfig>(FWK_CONFIG, { optional: true });
    private httpClient = inject(HttpClient);

    private _allCrudDefs: CrudDef[] = [];
    private _currentNavigation: Navigation | null = null;
    private _routerSubscription: any;
    private _loadingPromise: Promise<Navigation> | null = null;
    private _wasAuthenticated = false;

    constructor(
        @Inject(FWK_CRUD_MODULES_LOADER) private crudModulesLoader: any,
        @Inject(FWK_NAVIGATION_GROUPS) private navigationGroups: NavigationGroup[],
        private authService: AbstractAuthService,
        private router: Router,
        private _fwkNavigationService: FwkNavigationService,
        private i18nService: I18nService,
    ) {
        this.authService.authenticated$.subscribe((isAuthenticated) => {
            this._currentNavigation = null;
            this._loadingPromise = null;

            if (this._wasAuthenticated && !isAuthenticated) {
                this.clearExternalMenuCache();
            }
            this._wasAuthenticated = isAuthenticated;
        });
    }

    get navigation$(): Observable<Navigation> {
        return this._navigation.asObservable();
    }

    get allCrudDefs(): CrudDef[] {
        return this._allCrudDefs;
    }

    get(): Observable<Navigation> {
        if (!this._routerSubscription) {
            this._routerSubscription = this.router.events.pipe(
                filter(event => event instanceof NavigationEnd)
            ).subscribe(() => {
                this._updateActiveItemId();
            });
        }

        if (this._currentNavigation) {
            return of(this._currentNavigation);
        }

        if (this._loadingPromise) {
            return from(this._loadingPromise);
        }

        this._loadingPromise = this.buildDynamicNavigation().then(dynamicDefaultNav => {
            const navigationData: Navigation = {
                compact: [],
                default: dynamicDefaultNav,
                futuristic: [],
                horizontal: [],
            };
            this._currentNavigation = navigationData;
            this._updateActiveItemId();
            this._navigation.next(navigationData);
            this._loadingPromise = null;
            return navigationData;
        });

        return from(this._loadingPromise);
    }

    refresh(forceExternalReload: boolean = false): void {
        if (forceExternalReload) {
            this.clearExternalMenuCache();
        }
        this._currentNavigation = null;
        this._loadingPromise = null;
        this.get().subscribe();
    }

    public clearExternalMenuCache(): void {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.removeItem(this.getExternalMenuStorageKey());
            }
        } catch (e) {
            console.warn('[NavigationService] No se pudo limpiar caché de Accesos Externos:', e);
        }
    }

    private getExternalMenuStorageKey(): string {
        return `${this.fwkConfig?.appId || 'app'}_accesoExternoMenu`;
    }

    private readExternalMenuCache(endpointUrl: string): ExternalNavigationItem[] | null {
        try {
            if (typeof localStorage === 'undefined') {
                return null;
            }
            const raw = localStorage.getItem(this.getExternalMenuStorageKey());
            if (!raw) {
                return null;
            }
            const parsed: CachedExternalMenu = JSON.parse(raw);
            if (parsed && parsed.endpoint === endpointUrl && Array.isArray(parsed.items)) {
                return parsed.items;
            }
            return null;
        } catch (e) {
            return null;
        }
    }

    private saveExternalMenuCache(endpointUrl: string, items: ExternalNavigationItem[]): void {
        try {
            if (typeof localStorage !== 'undefined') {
                const payload: CachedExternalMenu = { endpoint: endpointUrl, items };
                localStorage.setItem(this.getExternalMenuStorageKey(), JSON.stringify(payload));
            }
        } catch (e) {
            console.warn('[NavigationService] No se pudo guardar caché de Accesos Externos:', e);
        }
    }

    private async loadExternalNavigationItems(): Promise<ExternalNavigationItem[]> {
        const endpointUrl = this.fwkConfig?.accesoExternoMenu?.trim();
        if (!endpointUrl) {
            return [];
        }

        const cached = this.readExternalMenuCache(endpointUrl);
        if (cached !== null) {
            return cached;
        }

        const response = await lastValueFrom(
            this.httpClient.get<any>(endpointUrl).pipe(
                catchError(error => {
                    console.warn('[NavigationService] No se pudieron cargar los Accesos Externos:', error);
                    return of(null);
                })
            )
        );

        if (response === null) {
            return [];
        }

        const rawItems = response && response.data !== undefined ? response.data : response;
        if (!Array.isArray(rawItems)) {
            return [];
        }

        const validItems: ExternalNavigationItem[] = rawItems
            .filter((item: any) => item && item.label && item.url)
            .map((item: any) => ({
                id: item.id,
                label: String(item.label),
                url: String(item.url),
                icon: item.icon ?? null
            }));

        this.saveExternalMenuCache(endpointUrl, validItems);
        return validItems;
    }

    private normalizeExternalUrl(url: string): string {
        const trimmed = url.trim();
        if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
            return trimmed;
        }
        return `https://${trimmed}`;
    }

    private async loadAllCrudDefs(): Promise<CrudDef[]> {
        const crudModules = await this.crudModulesLoader();
        const loaderPromises = crudModules.map(moduleDef => moduleDef.loader());
        const loadedModules = await Promise.all(loaderPromises);

        const defs = loadedModules.map(module => {
            const defKey = Object.keys(module).find(key => key.endsWith('_DEF'));
            return defKey ? module[defKey] : null;
        }).filter(Boolean) as CrudDef[];

        defs.forEach(def => {
            if (def.i18n) {
                this.i18nService.addI18n(def.i18n);
            }
        });

        return defs;
    }

    private sortNavigationItems = (a: ExtendedNavigationItem, b: ExtendedNavigationItem): number => {
        if (a.order !== undefined && b.order !== undefined) {
            return a.order - b.order;
        }
        if (a.order !== undefined && b.order === undefined) {
            return -1;
        }
        if (b.order !== undefined && a.order === undefined) {
            return 1;
        }

        const typeWeights: Record<string, number> = {
            'group': 1,
            'collapsable': 2,
            'basic': 3,
            'aside': 4,
            'divider': 5,
            'spacer': 6
        };

        const aWeight = typeWeights[a.type] || 10;
        const bWeight = typeWeights[b.type] || 10;

        if (aWeight !== bWeight) {
            return aWeight - bWeight;
        }

        return (a.title || '').localeCompare(b.title || '');
    };

    private async buildDynamicNavigation(): Promise<FwkNavigationItem[]> {
        const [crudDefs, externalItems] = await Promise.all([
            this.loadAllCrudDefs(),
            this.loadExternalNavigationItems()
        ]);
        this._allCrudDefs = crudDefs;

        const defaultTitle = this.i18nService.getDictionary('fwk')?.translate?.('menu_principal') || 'Menú General';
        const menuPrincipalGroup: ExtendedNavigationItem = {
            id: 'menu-general',
            title: defaultTitle,
            type: 'group',
            children: [],
            order: -1
        };

        const collapsibleMenus = new Map<string, ExtendedNavigationItem>();

        this.navigationGroups.forEach((groupDef: NavigationGroup) => {
            collapsibleMenus.set(groupDef.id, {
                id: groupDef.id,
                title: groupDef.title,
                type: groupDef.type || 'collapsable',
                icon: groupDef.icon,
                children: [],
                order: (groupDef as any).order !== undefined ? (groupDef as any).order : 1
            });
        });

        // 1. Welcome navigation item opcional (desde fwkConfig.welcome)
        const welcomeConfig = this.fwkConfig?.welcome as any;
        if (welcomeConfig?.showInMenu) {
            const welcomeTitle = welcomeConfig.menuTitle || welcomeConfig.title || this.i18nService.getDictionary('fwk')?.translate?.('breadcrumb_home') || 'Inicio';
            const welcomeItem: ExtendedNavigationItem = {
                id: 'welcome',
                title: welcomeTitle,
                type: 'basic',
                icon: welcomeConfig.icon || 'heroicons_outline:home',
                link: welcomeConfig.url || '/welcome',
                order: welcomeConfig.order !== undefined ? welcomeConfig.order : -1
            };

            if (welcomeConfig.group) {
                const parentMenu = collapsibleMenus.get(welcomeConfig.group);
                if (parentMenu) {
                    parentMenu.children?.push(welcomeItem);
                } else {
                    menuPrincipalGroup.children?.push(welcomeItem);
                }
            } else {
                menuPrincipalGroup.children?.push(welcomeItem);
            }
        }

        // 2. Custom navigation items opcionales (desde fwkConfig)
        const customItems: FwkNavigationItem[] = [
            ...(this.fwkConfig?.customNavigationItems || []),
            ...(this.fwkConfig?.navigationItems || []),
            ...((this.fwkConfig as any)?.navigation?.items || [])
        ];

        customItems.forEach(item => {
            const extItem: ExtendedNavigationItem = { ...item };
            const groupName = (item as any).group;
            if (groupName) {
                const parentMenu = collapsibleMenus.get(groupName);
                if (parentMenu) {
                    parentMenu.children?.push(extItem);
                } else {
                    menuPrincipalGroup.children?.push(extItem);
                }
            } else {
                menuPrincipalGroup.children?.push(extItem);
            }
        });

        // 3. CRUD defs navigation
        crudDefs.forEach(def => {
            const navDef = def.navigation;
            const readPermission = def.security?.readAccess;

            if (!this.authService.hasPermission(readPermission) || !navDef || navDef.showInMenu === false) {
                return;
            }

            let translatedTitle = navDef.translateKey;
            if (def.i18n && navDef.translateKey) {
                const dictionary = def.i18n.words || def.i18n.dictionary;
                if (dictionary && dictionary[navDef.translateKey]) {
                    translatedTitle = dictionary[navDef.translateKey];
                }
            }

            const navItem: ExtendedNavigationItem = {
                id: navDef.id,
                title: translatedTitle,
                type: 'basic',
                icon: navDef.icon,
                link: navDef.url,
                order: navDef.order
            };

            if (navDef.group) {
                const groupParts = navDef.group.split('.');
                const rootGroupId = groupParts[0];
                let parentMenu = collapsibleMenus.get(rootGroupId);

                if (!parentMenu) {
                    console.warn(`[NavigationService] Grupo '${rootGroupId}' no encontrado para ${navDef.id}.`);
                    menuPrincipalGroup.children?.push(navItem);
                    return;
                }

                for (let i = 1; i < groupParts.length; i++) {
                    const subGroupId = groupParts.slice(0, i + 1).join('.');
                    let subGroup = parentMenu.children?.find(child => child.id === subGroupId);
                    if (!subGroup) {
                        const part = groupParts[i];
                        const formattedTitle = part.split(/[-_]/)
                            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
                            .join(' ');
                        subGroup = {
                            id: subGroupId,
                            title: formattedTitle,
                            type: 'collapsable',
                            children: []
                        };
                        parentMenu.children?.push(subGroup);
                    }
                    parentMenu = subGroup as ExtendedNavigationItem;
                }
                parentMenu.children?.push(navItem);

            } else {
                menuPrincipalGroup.children?.push(navItem);
            }
        });

        const rootItems: ExtendedNavigationItem[] = [];

        collapsibleMenus.forEach(menu => {
            if (menu.children && menu.children.length > 0) {
                menu.children.sort(this.sortNavigationItems);
                rootItems.push(menu);
            }
        });

        if (menuPrincipalGroup.children && menuPrincipalGroup.children.length > 0) {
            menuPrincipalGroup.children.sort(this.sortNavigationItems);
            rootItems.push(menuPrincipalGroup);
        }

        if (externalItems.length > 0) {
            const groupId = 'accesos-externos';
            const externalGroup: ExtendedNavigationItem = {
                id: groupId,
                title: 'Accesos Externos',
                type: 'collapsable',
                icon: 'heroicons_outline:arrow-top-right-on-square',
                order: 999,
                children: externalItems.map((item, index) => ({
                    id: `${groupId}.${item.id ?? index}`,
                    title: item.label,
                    type: 'basic',
                    icon: item.icon || 'heroicons_outline:link',
                    link: this.normalizeExternalUrl(item.url),
                    externalLink: true,
                    target: '_blank'
                }))
            };
            rootItems.push(externalGroup);
        }

        const hasNavigableItems = (items: ExtendedNavigationItem[]): boolean => {
            return items.some(item => {
                if (item.type === 'basic' || item.link) {
                    return true;
                }
                if (item.type === 'collapsable' && item.children && item.children.length > 0) {
                    return hasNavigableItems(item.children as ExtendedNavigationItem[]);
                }
                if (item.type === 'group' && item.children && item.children.length > 0) {
                    return hasNavigableItems(item.children as ExtendedNavigationItem[]);
                }
                return false;
            });
        };

        if (!hasNavigableItems(rootItems)) {
            return [];
        }

        const hasGroupHeader = rootItems.some(item => item.type === 'group');
        if (!hasGroupHeader) {
            rootItems.unshift(menuPrincipalGroup);
        }

        rootItems.sort(this.sortNavigationItems);

        return rootItems;
    }

    private _updateActiveItemId() {
        if (!this._currentNavigation) return;

        const url = this.router.url;
        const urlWithoutParams = url.split('?')[0].split('#')[0];

        const activeNavDef = this._allCrudDefs
            .map(d => d.navigation)
            .filter(n => !!n)
            .find(n => {
                if (!n.url) return false;
                const navUrlWithoutParams = n.url.split('?')[0].split('#')[0];
                return urlWithoutParams === navUrlWithoutParams || urlWithoutParams.startsWith(navUrlWithoutParams + '/');
            });

        this._resetActiveForced(this._currentNavigation.default);
        this._resetActiveForced(this._currentNavigation.compact);
        this._resetActiveForced(this._currentNavigation.futuristic);
        this._resetActiveForced(this._currentNavigation.horizontal);

        if (activeNavDef?.activeItemId) {
            this._setActiveById(this._currentNavigation.default, activeNavDef.activeItemId);
            this._setActiveById(this._currentNavigation.compact, activeNavDef.activeItemId);
            this._setActiveById(this._currentNavigation.futuristic, activeNavDef.activeItemId);
            this._setActiveById(this._currentNavigation.horizontal, activeNavDef.activeItemId);
        }

        this._navigation.next({
            default: [...(this._currentNavigation.default || [])],
            compact: [...(this._currentNavigation.compact || [])],
            futuristic: [...(this._currentNavigation.futuristic || [])],
            horizontal: [...(this._currentNavigation.horizontal || [])]
        });

    this._refreshFwkNavigation();
    }

    public getCrudDefByUrl(url: string): CrudDef | undefined {
        const normalize = (u: string) => (u || '').split('?')[0].split('#')[0].toLowerCase().replace(/^\/+|\/+$/g, '');
        const urlClean = normalize(url);
        
        const matches = this._allCrudDefs.filter(d => {
            if (!d.navigation?.url) return false;
            const navUrlClean = normalize(d.navigation.url);
            return urlClean === navUrlClean || urlClean.startsWith(navUrlClean + '/');
        });

        if (matches.length === 0) return undefined;

        return matches.reduce((prev, curr) => {
            const prevUrl = prev.navigation?.url || '';
            const currUrl = curr.navigation?.url || '';
            return currUrl.length > prevUrl.length ? curr : prev;
        });
    }

    public getNavigationItemByUrl(url: string, items?: FwkNavigationItem[]): FwkNavigationItem | undefined {
        const navigationItems = items || this._currentNavigation?.default || [];
        const urlWithoutParams = (url || '').split('?')[0].toLowerCase();

        for (const item of navigationItems) {
            if (item.link) {
                const itemLink = (item.link || '').split('?')[0].toLowerCase();
                if (itemLink === urlWithoutParams) {
                    return item;
                }
            }
            if (item.children) {
                const found = this.getNavigationItemByUrl(url, item.children);
                if (found) return found;
            }
        }
        return undefined;
    }

    private _refreshFwkNavigation() {
        ['mainNavigation', 'default', 'compact', 'futuristic', 'horizontal'].forEach(name => {
            const component = this._fwkNavigationService.getComponent<any>(name);
            if (component && typeof component.refresh === 'function') {
                component.refresh();
            }
        });
    }

    private _resetActiveForced(items: FwkNavigationItem[]) {
        items.forEach(item => {
            item.active = false;
            if (item.children) {
                this._resetActiveForced(item.children);
            }
        });
    }

    private _setActiveById(items: FwkNavigationItem[], id: string) {
        items.forEach(item => {
            if (item.id === id) {
                item.active = true;
            }
            if (item.children) {
                this._setActiveById(item.children, id);
            }
        });
    }
}
/* CowAgent Console PWA runtime:
   - Registers /sw.js cleanly without conflicting with remote /instance-sw.js routing
   - Captures beforeinstallprompt & hides install controls automatically in standalone mode
   - Provides iOS Safari Add-to-Home-Screen guide modal + desktop fallback instructions
   - Tracks browser online/offline state with a non-intrusive connectivity banner */

(function () {
    let deferredInstallPrompt = null;
    let swRegistration = null;

    function _pwaT(key, fallback) {
        if (typeof t === 'function') {
            const val = t(key);
            if (val && val !== key) return val;
        }
        return fallback;
    }

    function isStandaloneMode() {
        try {
            return Boolean(
                (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
                window.navigator.standalone === true
            );
        } catch (_) {
            return false;
        }
    }

    function isIOSDevice() {
        try {
            const ua = (window.navigator.userAgent || '').toLowerCase();
            return /iphone|ipad|ipod/.test(ua) || (ua.includes('mac') && 'ontouchend' in document);
        } catch (_) {
            return false;
        }
    }

    function syncThemeColorMeta() {
        const meta = document.getElementById('pwa-theme-color');
        if (!meta) return;
        const isDark = document.documentElement.classList.contains('dark');
        meta.setAttribute('content', isDark ? '#111111' : '#f9fafb');
    }

    function updateInstallUI() {
        const installed = isStandaloneMode();
        const headerBtn = document.getElementById('pwa-install-btn');
        const menuBtn = document.getElementById('pwa-install-menu-item');
        const labelEl = document.getElementById('pwa-install-label');

        if (headerBtn) {
            headerBtn.classList.toggle('hidden', installed);
            headerBtn.classList.toggle('inline-flex', !installed);
            headerBtn.setAttribute(
                'title',
                deferredInstallPrompt
                    ? _pwaT('pwa_install_native_tip', 'Install CowAgent Console as an app')
                    : _pwaT('pwa_install_tip', 'Install CowAgent App')
            );
        }
        if (menuBtn) {
            menuBtn.classList.toggle('hidden', installed);
        }
        if (labelEl) {
            labelEl.textContent = deferredInstallPrompt
                ? _pwaT('pwa_install_btn', 'Install App')
                : (isIOSDevice() ? _pwaT('pwa_install_ios_btn', 'Install App') : _pwaT('pwa_install_btn', 'Install App'));
        }
    }

    function updateOfflineUI() {
        const banner = document.getElementById('pwa-offline-banner');
        if (!banner) return;
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        banner.classList.toggle('hidden', !offline);
        banner.classList.toggle('flex', offline);
    }

    function openInstallGuideModal() {
        const overlay = document.getElementById('pwa-install-modal');
        if (!overlay) return;
        const iosSection = document.getElementById('pwa-guide-ios');
        const browserSection = document.getElementById('pwa-guide-browser');
        const ios = isIOSDevice();
        if (iosSection) iosSection.classList.toggle('hidden', !ios);
        if (browserSection) browserSection.classList.toggle('hidden', ios);
        overlay.classList.remove('hidden');
    }

    function closeInstallGuideModal() {
        const overlay = document.getElementById('pwa-install-modal');
        if (overlay) overlay.classList.add('hidden');
    }

    async function triggerInstall() {
        if (isStandaloneMode()) {
            updateInstallUI();
            return false;
        }
        if (deferredInstallPrompt) {
            try {
                await deferredInstallPrompt.prompt();
                const choice = await deferredInstallPrompt.userChoice;
                if (choice && choice.outcome === 'accepted') {
                    deferredInstallPrompt = null;
                    updateInstallUI();
                    return true;
                }
            } catch (_) {
                openInstallGuideModal();
            }
            return false;
        }
        openInstallGuideModal();
        return false;
    }

    function showUpdateToast(worker) {
        if (document.getElementById('pwa-update-toast')) return;
        const toast = document.createElement('div');
        toast.id = 'pwa-update-toast';
        toast.className = 'fixed bottom-4 right-4 z-[220] flex items-center gap-3 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs shadow-xl border border-white/10';
        toast.innerHTML = '<span>New CowAgent update available</span><button type="button" id="pwa-update-reload" class="px-2.5 py-1 rounded-lg bg-primary-500 hover:bg-primary-600 font-medium cursor-pointer">Reload</button>';
        document.body.appendChild(toast);
        const btn = document.getElementById('pwa-update-reload');
        if (btn) {
            btn.addEventListener('click', () => {
                try { worker.postMessage({ type: 'SKIP_WAITING' }); } catch (_) {}
                location.reload();
            });
        }
    }

    async function registerPwaServiceWorker() {
        if (!('serviceWorker' in navigator)) return null;
        if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
            return null;
        }
        // Preserve remote instance proxy worker when operating a paired remote device.
        if (typeof instanceActive === 'function' && instanceActive()) {
            return null;
        }
        try {
            const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
            swRegistration = reg;
            reg.addEventListener('updatefound', () => {
                const installing = reg.installing;
                if (!installing) return;
                installing.addEventListener('statechange', () => {
                    if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                        showUpdateToast(installing);
                    }
                });
            });
            return reg;
        } catch (_) {
            return null;
        }
    }

    function initPwa() {
        syncThemeColorMeta();
        updateInstallUI();
        updateOfflineUI();

        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();
            deferredInstallPrompt = e;
            updateInstallUI();
        });

        window.addEventListener('appinstalled', () => {
            deferredInstallPrompt = null;
            closeInstallGuideModal();
            updateInstallUI();
        });

        window.addEventListener('online', () => {
            updateOfflineUI();
            window.dispatchEvent(new CustomEvent('cowagent:reconnected'));
        });
        window.addEventListener('offline', updateOfflineUI);

        if (window.matchMedia) {
            const mq = window.matchMedia('(display-mode: standalone)');
            if (mq.addEventListener) {
                mq.addEventListener('change', updateInstallUI);
            }
        }

        // Keep browser status-bar theme-color aligned with light/dark mode toggles.
        const themeObserver = new MutationObserver(() => syncThemeColorMeta());
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

        registerPwaServiceWorker();
    }

    window.CowPWA = {
        init: initPwa,
        install: triggerInstall,
        closeGuide: closeInstallGuideModal,
        isInstalled: isStandaloneMode,
        isIOS: isIOSDevice,
        isOnline: () => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true),
        register: registerPwaServiceWorker,
        getRegistration: () => swRegistration,
    };

    window.triggerPWAInstall = triggerInstall;
    window.closePWAInstallModal = closeInstallGuideModal;
    window.refreshPWAInstallUI = updateInstallUI;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initPwa);
    } else {
        initPwa();
    }
})();

import { type ReactNode, useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronUp,
  Disc,
  Download,
  Home,
  ListMusic,
  LogOut,
  Menu,
  Mic,
  Music,
  Radio,
  Settings,
  Users,
  X,
} from 'lucide-react';
import type { UserSummary } from '@yimsta/contracts';
import { apiRequest } from '../lib/api.js';
import { clearAuthToken } from '../lib/auth.js';
import { detectDeviceType, type DeviceType } from '../lib/deviceDetection.js';
import { useJukeboxPlayback } from '../engines/jukebox/JukeboxAudioEngine.js';
import NowPlayingOverlay from './NowPlayingOverlay.js';

export default function Layout() {
  const { currentSong, queue, togglePlay } = useJukeboxPlayback();
  const hasActivePlayback = Boolean(currentSong || queue.length > 0);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [expandedSection, setExpandedSection] = useState<'jukebox' | 'settings' | null>(null);
  const [deviceType, setDeviceType] = useState<DeviceType>(() => detectDeviceType());
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 1280px)').matches : false,
  );
  const navigate = useNavigate();
  const location = useLocation();

  const authQuery = useQuery({
    queryKey: ['auth-me'],
    queryFn: () => apiRequest<{ user: UserSummary }>('/api/auth/me'),
    retry: false,
  });

  useEffect(() => {
    if (authQuery.isError) {
      navigate('/login');
    }
  }, [authQuery.isError, navigate]);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (location.pathname.startsWith('/library')) setExpandedSection('jukebox');
    else if (['/settings', '/download', '/users'].includes(location.pathname)) setExpandedSection('settings');
    else setExpandedSection(null);
  }, [location.pathname]);

  useEffect(() => {
    const onResize = () => {
      setDeviceType(detectDeviceType());
      setIsDesktop(window.matchMedia('(min-width: 1280px)').matches);
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      if (e.code === 'Space' && currentSong) {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentSong, togglePlay]);

  const user = authQuery.data?.user;
  const isRightPanelRoute = location.pathname === '/' || location.pathname.startsWith('/library');
  const isRightPanelVisible = isDesktop && isRightPanelRoute;
  const isBottomOverlayVisible = !isRightPanelVisible && hasActivePlayback;

  const handleLogout = async () => {
    clearAuthToken();
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    navigate('/login');
  };

  if (authQuery.isLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#0A0B10] text-white">
        <div className="flex flex-col items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-[#F472B6]/10 border border-[#F472B6]/20 flex items-center justify-center">
            <Disc className="w-6 h-6 text-[#F472B6] animate-spin" />
          </div>
          <span className="text-xs text-zinc-400 font-medium">Loading Yimsta...</span>
        </div>
      </div>
    );
  }

  return (
    <div
      data-device-type={deviceType}
      className={`w-full h-screen bg-[#0A0B10] text-zinc-100 overflow-hidden font-sans yk-desktop-layout ${
        isRightPanelVisible ? 'yk-has-right-panel' : ''
      }`}
    >
      <aside className="yk-desktop-sidebar col-start-1 row-start-1 h-full w-full min-w-0 flex flex-col bg-[#11121A] border-r border-white/5">
        <div className="p-6 pb-5 flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#F472B6] to-[#DB2777] flex items-center justify-center shadow-lg shadow-[#F472B6]/20">
            <Mic className="w-5 h-5 text-white" />
          </div>
          <div>
            <span className="text-xl font-bold tracking-tight text-white block leading-none">Yimsta</span>
            <span className="text-[10px] text-zinc-400 font-medium tracking-wider uppercase mt-1 block">
              Karaoke Studio
            </span>
          </div>
        </div>

        <NavigationSections
          user={user}
          expandedSection={expandedSection}
          onToggleSection={(s) => setExpandedSection((cur) => (cur === s ? null : s))}
          variant="desktop"
          onNavigate={() => {}}
        />

        <div className="p-3 border-t border-white/5 bg-[#0D0E15]">
          <div className="flex items-center justify-between px-3 py-2.5 rounded-xl bg-[#171824] border border-white/5">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-zinc-800 border border-white/10 flex items-center justify-center text-xs font-bold text-white shrink-0">
                {user?.username?.[0]?.toUpperCase() || 'U'}
              </div>
              <div className="min-w-0">
                <span className="text-xs font-semibold text-white block truncate">{user?.username}</span>
                <span className="text-[10px] text-zinc-400 capitalize block truncate">{user?.role}</span>
              </div>
            </div>
            <button
              type="button"
              onClick={handleLogout}
              className="p-1.5 text-zinc-400 hover:text-[#F472B6] hover:bg-[#F472B6]/10 rounded-lg"
              title="Logout"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 yk-mobile-drawer flex">
          <div className="fixed inset-0 bg-black/80" onClick={() => setMobileMenuOpen(false)} />
          <div className="relative w-4/5 max-w-xs bg-[#11121A] border-r border-white/10 h-full flex flex-col z-10 p-5">
            <div className="flex items-center justify-between pb-5 border-b border-white/5">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[#F472B6] flex items-center justify-center text-white">
                  <Mic className="w-5 h-5" />
                </div>
                <span className="text-lg font-bold text-white">Yimsta</span>
              </div>
              <button type="button" onClick={() => setMobileMenuOpen(false)} className="p-2 text-zinc-400">
                <X className="w-5 h-5" />
              </button>
            </div>
            <NavigationSections
              user={user}
              expandedSection={expandedSection}
              onToggleSection={(s) => setExpandedSection((cur) => (cur === s ? null : s))}
              variant="mobile"
              onNavigate={() => setMobileMenuOpen(false)}
            />
          </div>
        </div>
      )}

      <div className="flex min-w-0 min-h-0 flex-1 w-full flex-col overflow-hidden bg-[#0A0B10] yk-main-content">
        <div className="yk-mobile-header px-4 py-3 bg-[#11121A] border-b border-white/5 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-[#F472B6] flex items-center justify-center text-white">
              <Mic className="w-4 h-4" />
            </div>
            <span className="font-bold text-white">Yimsta</span>
          </div>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            className="p-2 text-zinc-300 rounded-lg bg-zinc-800/60"
            aria-label="Open navigation menu"
          >
            <Menu className="w-5 h-5" />
          </button>
        </div>

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[#0A0B10]">
          <main className={`min-h-0 min-w-0 flex-1 overflow-y-auto ${isBottomOverlayVisible ? 'pb-24' : 'pb-8'}`}>
            <Outlet context={{ user }} />
          </main>
          {isBottomOverlayVisible && <NowPlayingOverlay mode="overlay" />}
        </div>
      </div>

      {isRightPanelVisible && (
        <aside className="hidden xl:flex yk-right-panel xl:col-start-3 xl:row-start-1 h-full min-h-0 w-full min-w-0 overflow-hidden border-l border-white/5 bg-[#11121A]">
          <NowPlayingOverlay mode="panel" />
        </aside>
      )}
    </div>
  );
}

function NavigationSections({
  user,
  expandedSection,
  onToggleSection,
  variant,
  onNavigate,
}: {
  user?: UserSummary;
  expandedSection: 'jukebox' | 'settings' | null;
  onToggleSection: (section: 'jukebox' | 'settings') => void;
  variant: 'desktop' | 'mobile';
  onNavigate: () => void;
}) {
  const location = useLocation();
  const iconSize = variant === 'mobile' ? 'w-5 h-5' : 'w-4 h-4';
  const isJukeboxActive =
    location.pathname === '/library' && (!location.search || location.search === '?tab=home');

  return (
    <nav className="flex-1 px-3 py-4 space-y-1.5 overflow-y-auto">
      <div className="px-3 pb-2 text-[11px] font-semibold text-zinc-500 uppercase tracking-wider">Menu</div>
      <NavItem to="/" icon={<Home className={iconSize} />} label="Home" onNavigate={onNavigate} />

      <div className="space-y-1">
        <div
          className={`flex items-center rounded-xl transition-colors ${
            isJukeboxActive ? 'bg-[#F472B6]/15 border border-[#F472B6]/25' : 'hover:bg-white/5'
          }`}
        >
          <NavLink
            to="/library"
            onClick={onNavigate}
            className={`flex flex-1 items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium ${
              isJukeboxActive ? 'text-[#F472B6] font-semibold' : 'text-zinc-400 hover:text-white'
            }`}
          >
            <Music className={iconSize} />
            <span>Jukebox</span>
          </NavLink>
          <button
            type="button"
            onClick={() => onToggleSection('jukebox')}
            className="mr-1 p-2 rounded-lg text-zinc-400 hover:text-white"
          >
            {expandedSection === 'jukebox' ? (
              <ChevronUp className={iconSize} />
            ) : (
              <ChevronDown className={iconSize} />
            )}
          </button>
        </div>
        {expandedSection === 'jukebox' && (
          <div className="pl-4 space-y-1">
            <NavItem to="/library?tab=songs" icon={<Music className={iconSize} />} label="Songs" onNavigate={onNavigate} />
            <NavItem to="/library?tab=albums" icon={<Disc className={iconSize} />} label="Albums" onNavigate={onNavigate} />
            <NavItem to="/library?tab=artists" icon={<Mic className={iconSize} />} label="Artists" onNavigate={onNavigate} />
            <NavItem to="/library?tab=playlists" icon={<ListMusic className={iconSize} />} label="Playlists" onNavigate={onNavigate} />
          </div>
        )}
      </div>

      <NavItem to="/rooms" icon={<Radio className={iconSize} />} label="Karaoke Room" onNavigate={onNavigate} />

      <div className="space-y-1">
        <div
          className={`flex items-center rounded-xl transition-colors ${
            location.pathname === '/settings' ? 'bg-[#F472B6]/15 border border-[#F472B6]/25' : 'hover:bg-white/5'
          }`}
        >
          <NavLink
            to="/settings"
            onClick={onNavigate}
            className={`flex flex-1 items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium ${
              location.pathname === '/settings' ? 'text-[#F472B6] font-semibold' : 'text-zinc-400 hover:text-white'
            }`}
          >
            <Settings className={iconSize} />
            <span>Settings</span>
          </NavLink>
          <button
            type="button"
            onClick={() => onToggleSection('settings')}
            className="mr-1 p-2 rounded-lg text-zinc-400 hover:text-white"
          >
            {expandedSection === 'settings' ? (
              <ChevronUp className={iconSize} />
            ) : (
              <ChevronDown className={iconSize} />
            )}
          </button>
        </div>
        {expandedSection === 'settings' && user?.role === 'admin' && (
          <div className="pl-4 space-y-1">
            <NavItem to="/download" icon={<Download className={iconSize} />} label="Download Music" onNavigate={onNavigate} />
            <NavItem to="/users" icon={<Users className={iconSize} />} label="Users" onNavigate={onNavigate} />
          </div>
        )}
      </div>
    </nav>
  );
}

function NavItem({
  to,
  icon,
  label,
  onNavigate,
}: {
  to: string;
  icon: ReactNode;
  label: string;
  onNavigate: () => void;
}) {
  const location = useLocation();
  const currentUrl = location.pathname + location.search;
  const isActive = to === '/' ? location.pathname === '/' : to.includes('?') ? currentUrl === to : location.pathname === to;

  return (
    <NavLink
      to={to}
      onClick={onNavigate}
      className={`flex items-center gap-3 px-3.5 py-2.5 rounded-xl transition-all text-sm font-medium ${
        isActive
          ? 'bg-[#F472B6]/15 text-[#F472B6] font-semibold border border-[#F472B6]/25'
          : 'text-zinc-400 hover:text-white hover:bg-white/5'
      }`}
    >
      {icon}
      <span>{label}</span>
    </NavLink>
  );
}

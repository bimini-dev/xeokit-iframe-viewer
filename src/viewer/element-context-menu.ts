import { t } from '../i18n';
import type { SceneMenuActionMessage } from '../protocol';
import type { EntityRecord } from './types';

/** Positions the scene menu and reports element actions and independent visibility resets. */
export class ElementContextMenu {
	private readonly items: HTMLButtonElement[];
	private readonly heading: HTMLElement | null;
	private readonly title: HTMLElement | null;
	private readonly type: HTMLElement | null;
	private readonly isolateLabel: HTMLElement | null;
	private readonly resetSeparator: HTMLElement | null;
	private isolationTargets: ReadonlySet<string> = new Set();
	private isolationActive: boolean = false;
	private hasHiddenElements: boolean = false;
	private resetActionsEnabled: boolean = false;
	private noteActionsEnabled: boolean = false;
	private noteTargetAllowed: boolean = false;
	private elementId: string | null = null;

	constructor(
		private readonly menu: HTMLElement,
		onAction: (message: SceneMenuActionMessage) => void,
		onDismiss: () => void
	) {
		this.items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button'));
		this.heading = menu.querySelector('[data-menu-heading]');
		this.title = menu.querySelector('[data-menu-title]');
		this.type = menu.querySelector('[data-menu-type]');
		this.isolateLabel = menu.querySelector('[data-i18n="sceneMenu.isolate"]');
		this.resetSeparator = menu.querySelector('[data-menu-reset-separator]');
		for (const item of this.items) {
			item.addEventListener('click', () => {
				const message: SceneMenuActionMessage | null = this.actionMessage(item.dataset.action);
				if (message === null) return;
				this.close();
				onAction(message);
			});
		}
		menu.addEventListener('keydown', (event: KeyboardEvent) => this.handleKeyDown(event));
		// Native light dismissal and Escape close the popover without calling close().
		menu.addEventListener('beforetoggle', (event: ToggleEvent) => {
			if (event.newState !== 'closed') return;
			this.elementId = null;
			onDismiss();
		});
		window.addEventListener('blur', () => this.close());
		window.addEventListener('resize', () => this.close());
	}

	open(element: EntityRecord | null, x: number, y: number, noteTargetAllowed: boolean): void {
		this.elementId = element?.id ?? null;
		this.noteTargetAllowed = noteTargetAllowed;
		const items: HTMLButtonElement[] = this.updateItems();
		if (!items.length) return;

		if (this.heading) this.heading.hidden = element === null;
		if (this.title) this.title.textContent = element?.label ?? '';
		if (this.type) {
			const type: string = element?.type?.trim() ?? '';
			this.type.textContent = type;
			this.type.hidden = type.length === 0 || type === element?.label;
		}
		this.menu.setAttribute(
			'aria-label',
			element ? t('sceneMenu.label', element.label) : t('sceneMenu.resetLabel')
		);
		if (!this.menu.matches(':popover-open')) this.menu.showPopover();
		this.menu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - this.menu.offsetWidth))}px`;
		this.menu.style.top = `${Math.max(0, Math.min(y, window.innerHeight - this.menu.offsetHeight))}px`;
		items[0]?.focus();
	}

	close(): void {
		if (this.menu.matches(':popover-open')) this.menu.hidePopover();
	}

	setResetActionsEnabled(enabled: boolean): void {
		this.resetActionsEnabled = enabled;
		this.refreshOpenMenu();
	}

	setNoteActionsEnabled(enabled: boolean): void {
		this.noteActionsEnabled = enabled;
		this.refreshOpenMenu();
	}

	/** Track both the global isolation and explicit targets, including those started from the tree. */
	setIsolation(active: boolean, targetIds: readonly string[]): void {
		this.isolationActive = active;
		this.isolationTargets = new Set(active ? targetIds : []);
		this.refreshOpenMenu();
	}

	setHasHiddenElements(hasHiddenElements: boolean): void {
		this.hasHiddenElements = hasHiddenElements;
		this.refreshOpenMenu();
	}

	private actionMessage(action: string | undefined): SceneMenuActionMessage | null {
		switch (action) {
			case 'note':
				return this.noteActionsEnabled && this.noteTargetAllowed && this.elementId !== null
					? { type: 'sceneElementAction', action, elementId: this.elementId }
					: null;
			case 'hide':
			case 'isolate':
				return this.elementId === null
					? null
					: { type: 'sceneElementAction', action, elementId: this.elementId };
			case 'clearIsolation':
				return this.resetActionsEnabled && this.isolationActive
					? { type: 'sceneResetAction', action }
					: null;
			case 'restoreHiddenElements':
				return this.resetActionsEnabled && this.hasHiddenElements
					? { type: 'sceneResetAction', action }
					: null;
			default:
				return null;
		}
	}

	private updateItems(): HTMLButtonElement[] {
		this.updateIsolateLabel();
		const items: HTMLButtonElement[] = this.items.filter((item: HTMLButtonElement): boolean => {
			item.hidden = this.actionMessage(item.dataset.action) === null;
			return !item.hidden;
		});
		if (this.resetSeparator) {
			const hasResetAction: boolean = items.some((item: HTMLButtonElement): boolean =>
				item.hasAttribute('data-menu-reset')
			);
			this.resetSeparator.hidden = this.elementId === null || !hasResetAction;
		}
		return items;
	}

	private refreshOpenMenu(): void {
		if (!this.menu.matches(':popover-open')) return;
		const focused: Element | null = document.activeElement;
		const items: HTMLButtonElement[] = this.updateItems();
		if (!items.length) {
			this.close();
			return;
		}
		if (!items.some((item: HTMLButtonElement): boolean => item === focused)) items[0]?.focus();
	}

	private updateIsolateLabel(): void {
		if (!this.isolateLabel || this.elementId === null) return;
		const isolated: boolean = this.isolationTargets.has(this.elementId);
		this.isolateLabel.textContent = t(isolated ? 'sceneMenu.endIsolation' : 'sceneMenu.isolate');
	}

	private handleKeyDown(event: KeyboardEvent): void {
		const items: HTMLButtonElement[] = this.items.filter(
			(item: HTMLButtonElement): boolean => !item.hidden
		);
		const current: number = items.findIndex(
			(item: HTMLButtonElement): boolean => item === document.activeElement
		);
		const count: number = items.length;
		let next: number;
		switch (event.key) {
			case 'ArrowDown':
				next = (current + 1) % count;
				break;
			case 'ArrowUp':
				next = current <= 0 ? count - 1 : current - 1;
				break;
			case 'Home':
				next = 0;
				break;
			case 'End':
				next = count - 1;
				break;
			case 'Tab':
				this.close();
				return;
			default:
				return;
		}
		event.preventDefault();
		// xeokit listens for arrow keys on the document to move the camera.
		event.stopPropagation();
		items[next]?.focus();
	}
}

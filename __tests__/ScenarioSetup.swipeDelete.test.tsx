import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { ScenarioSetup } from '../components/ScenarioSetup';
import { decideSwipeAxis, projectSwipeRest, readSwipeVelocity, swipePassesThreshold } from '../components/SwipeToDeleteRow';
import type { Scenario } from '../types';
import * as scenarioService from '../services/scenarioService';
import { hasApiKeyOrEnv } from '../services/apiKeyService';

vi.mock('../services/apiKeyService', () => ({
  hasApiKeyOrEnv: vi.fn(() => true),
}));

vi.mock('../services/scenarioService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/scenarioService')>();
  return {
    ...actual,
    loadScenarios: vi.fn(async () => []),
    saveScenario: vi.fn(async (s: Scenario) => [s]),
    deleteScenario: vi.fn(async () => []),
  };
});

const scenario: Scenario = {
  id: 'sc-1',
  name: 'Bakery Visit',
  description: 'I went to a bakery and bought bread',
  createdAt: Date.UTC(2024, 2, 15, 12),
  isActive: true,
  steps: [{ id: 's1', text: 'Greet the baker' }],
};

const other: Scenario = {
  ...scenario,
  id: 'sc-2',
  name: 'Hotel Check-in',
  description: 'I checked into a hotel',
};

function baseProps() {
  return {
    onStartPractice: vi.fn(),
    onOpenApiKeyModal: vi.fn(),
    onClose: vi.fn(),
    isRecordingDescription: false,
    isTranscribingDescription: false,
    onStartRecordingDescription: vi.fn(),
    onStopRecordingDescription: vi.fn().mockResolvedValue(undefined),
    onCancelRecordingDescription: vi.fn(),
    isProcessingScenario: false,
    aiSummary: null,
    onSubmitDescription: vi.fn(),
    onEditScenario: vi.fn(),
    currentDescription: '',
    currentName: '',
    onDescriptionChange: vi.fn(),
    onNameChange: vi.fn(),
    showTranscriptOptions: false,
    rawTranscript: null,
    cleanedTranscript: null,
    onSelectTranscript: vi.fn(),
    onDismissTranscriptOptions: vi.fn(),
    canRetryDescriptionAudio: false,
    onRetryDescriptionAudio: vi.fn().mockResolvedValue(undefined),
    geminiKeyMissing: false,
    openaiKeyMissing: false,
    roadmapSteps: [],
    onRoadmapStepsChange: vi.fn(),
    onRegenerateRoadmap: vi.fn(),
    regeneratingScenario: null,
  };
}

async function openList(scenarios: Scenario[] = [scenario, other]) {
  vi.mocked(scenarioService.loadScenarios).mockResolvedValue(scenarios);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  render(<ScenarioSetup {...(baseProps() as any)} />);
  fireEvent.click(await screen.findByText(/show saved scenarios/i));
}

function swipeRow(name: string, fromX: number, toX: number, toY = 20) {
  const row = screen.getByText(name).closest('[data-swipe-row]') as HTMLElement;
  fireEvent.pointerDown(row, {
    clientX: fromX,
    clientY: 20,
    pointerId: 1,
    button: 0,
    pointerType: 'mouse',
  });
  fireEvent.pointerMove(row, {
    clientX: toX,
    clientY: toY,
    pointerId: 1,
    pointerType: 'mouse',
  });
  fireEvent.pointerUp(row, {
    clientX: toX,
    clientY: toY,
    pointerId: 1,
    pointerType: 'mouse',
  });
  return row;
}

async function findDeleteConfirm() {
  return screen.findByRole('dialog', { name: 'Delete scenario' });
}

function queryDeleteConfirm() {
  return screen.queryByRole('dialog', { name: 'Delete scenario' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(hasApiKeyOrEnv).mockReturnValue(true);
  vi.mocked(scenarioService.deleteScenario).mockResolvedValue([other]);
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      return 64;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      return 300;
    },
  });
});

describe('swipe rest projection', () => {
  it('treats half the row width as the commit threshold', () => {
    expect(swipePassesThreshold(-150, 300)).toBe(true);
    expect(swipePassesThreshold(-149, 300)).toBe(false);
  });

  it('lets a fast flick coast past the threshold after release', () => {
    const rest = projectSwipeRest(-40, -1.2, 300);
    expect(rest).toBeLessThan(-150);
    expect(swipePassesThreshold(rest, 300)).toBe(true);
  });

  it('does not commit a slow release that stays short of half the width', () => {
    const rest = projectSwipeRest(-40, -0.1, 300);
    expect(swipePassesThreshold(rest, 300)).toBe(false);
  });

  it('keeps flick velocity when release repeats the last position shortly after', () => {
    const velocity = readSwipeVelocity([
      { x: 0, t: 0 },
      { x: -40, t: 32 },
      { x: -40, t: 36 },
    ]);
    expect(velocity).toBeLessThan(-0.5);
  });

  it('treats a stationary hold before release as zero velocity', () => {
    const velocity = readSwipeVelocity([
      { x: 0, t: 0 },
      { x: -40, t: 32 },
      { x: -40, t: 140 },
    ]);
    expect(velocity).toBe(0);
  });

  it('keeps a left swipe undecided when the finger first drifts downward', () => {
    expect(decideSwipeAxis(-4, 9)).toBe('undecided');
    expect(decideSwipeAxis(-16, 12)).toBe('horizontal');
  });

  it('treats a mostly vertical movement as a list scroll', () => {
    expect(decideSwipeAxis(-2, 28)).toBe('vertical');
    expect(decideSwipeAxis(-1, -14)).toBe('vertical');
  });

  it('ignores pointer travel that never moves the row left', () => {
    const velocity = readSwipeVelocity([
      { x: 0, t: 0 },
      { x: 0, t: 100 },
      { x: 0, t: 116 },
      { x: 0, t: 120 },
    ]);
    expect(velocity).toBe(0);
  });
});

describe('ScenarioSetup · swipe to delete saved scenarios', () => {
  it('keeps the delete icon working as before', async () => {
    await openList();
    fireEvent.click(screen.getByRole('button', { name: 'Delete scenario Bakery Visit' }));
    const dialog = await findDeleteConfirm();
    expect(dialog).toHaveTextContent('Delete "Bakery Visit"? This cannot be undone.');
    expect(scenarioService.deleteScenario).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(scenarioService.deleteScenario).toHaveBeenCalledWith('sc-1'));
    await waitFor(() => expect(queryDeleteConfirm()).not.toBeInTheDocument());
  });

  it('does not start a text selection when the row is dragged', async () => {
    await openList();
    const name = screen.getByText('Bakery Visit');
    const event = new Event('selectstart', { bubbles: true, cancelable: true });
    name.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it('keeps swiping when a child loses pointer capture', async () => {
    await openList();
    const row = screen.getByText('Bakery Visit').closest('[data-swipe-row]') as HTMLElement;
    const content = row.querySelector('.scenario-swipe-row__content') as HTMLElement;
    fireEvent.pointerDown(row, {
      clientX: 220,
      clientY: 20,
      pointerId: 1,
      button: 0,
      pointerType: 'mouse',
    });
    fireEvent.pointerMove(row, {
      clientX: 180,
      clientY: 20,
      pointerId: 1,
      pointerType: 'mouse',
    });
    fireEvent.lostPointerCapture(content, { pointerId: 1 });
    fireEvent.pointerMove(row, {
      clientX: 140,
      clientY: 20,
      pointerId: 1,
      pointerType: 'mouse',
    });
    expect(content.style.translate).toBe('-80px 0');
  });

  it('slides the row without fading or shrinking it', async () => {
    await openList();
    const row = screen.getByText('Bakery Visit').closest('[data-swipe-row]') as HTMLElement;
    fireEvent.pointerDown(row, {
      clientX: 220,
      clientY: 20,
      pointerId: 1,
      button: 0,
      pointerType: 'mouse',
    });
    fireEvent.pointerMove(row, {
      clientX: 120,
      clientY: 20,
      pointerId: 1,
      pointerType: 'mouse',
    });

    const content = row.querySelector('.scenario-swipe-row__content') as HTMLElement;
    expect(Number(content.style.opacity)).toBe(1);
    expect(row.style.height).toBe('');
    expect(content.style.translate).toBe('-100px 0');
    expect(queryDeleteConfirm()).not.toBeInTheDocument();
    expect(scenarioService.deleteScenario).not.toHaveBeenCalled();
  });

  it('asks for confirmation only after the row passes half its width, then deletes after the collapse', async () => {
    await openList();
    const row = screen.getByText('Bakery Visit').closest('[data-swipe-row]') as HTMLElement;
    swipeRow('Bakery Visit', 240, 40);
    expect(queryDeleteConfirm()).not.toBeInTheDocument();
    const dialog = await findDeleteConfirm();
    const content = row.querySelector('.scenario-swipe-row__content') as HTMLElement;
    expect(parseFloat(content.style.translate)).toBeLessThan(-290);
    expect(row.style.height).toBe('');
    expect(dialog).toHaveTextContent('Delete "Bakery Visit"? This cannot be undone.');
    expect(scenarioService.deleteScenario).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(scenarioService.deleteScenario).toHaveBeenCalledWith('sc-1'));
  });

  it('does not delete when the confirmation is declined', async () => {
    await openList();
    swipeRow('Bakery Visit', 240, 40);
    const dialog = await findDeleteConfirm();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(scenarioService.deleteScenario).not.toHaveBeenCalled();
    expect(screen.getByText('Bakery Visit')).toBeInTheDocument();
    await waitFor(() => {
      const row = screen.getByText('Bakery Visit').closest('[data-swipe-row]') as HTMLElement;
      const content = row.querySelector('.scenario-swipe-row__content') as HTMLElement;
      expect(parseFloat(content.style.translate)).toBe(0);
    });
  });

  it('does not delete on a short left swipe', async () => {
    await openList();
    swipeRow('Bakery Visit', 220, 190);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(scenarioService.deleteScenario).not.toHaveBeenCalled();
    expect(queryDeleteConfirm()).not.toBeInTheDocument();
  });

  it('keeps sliding left when the finger drifts vertically after the swipe starts', async () => {
    await openList();
    const row = screen.getByText('Bakery Visit').closest('[data-swipe-row]') as HTMLElement;
    const content = row.querySelector('.scenario-swipe-row__content') as HTMLElement;
    fireEvent.pointerDown(row, {
      clientX: 220,
      clientY: 20,
      pointerId: 1,
      button: 0,
      pointerType: 'touch',
    });
    fireEvent.pointerMove(row, {
      clientX: 180,
      clientY: 20,
      pointerId: 1,
      pointerType: 'touch',
    });
    fireEvent.pointerMove(row, {
      clientX: 140,
      clientY: 58,
      pointerId: 1,
      pointerType: 'touch',
    });
    expect(content.style.translate).toBe('-80px 0');
  });

  it('starts a left swipe even when the finger first moves slightly downward', async () => {
    await openList();
    const row = screen.getByText('Bakery Visit').closest('[data-swipe-row]') as HTMLElement;
    const content = row.querySelector('.scenario-swipe-row__content') as HTMLElement;
    fireEvent.pointerDown(row, {
      clientX: 220,
      clientY: 20,
      pointerId: 1,
      button: 0,
      pointerType: 'touch',
    });
    fireEvent.pointerMove(row, {
      clientX: 216,
      clientY: 29,
      pointerId: 1,
      pointerType: 'touch',
    });
    fireEvent.pointerMove(row, {
      clientX: 160,
      clientY: 36,
      pointerId: 1,
      pointerType: 'touch',
    });
    expect(content.style.translate).toBe('-60px 0');
  });

  it('leaves a mostly vertical drag to the list scroll', async () => {
    await openList();
    const row = screen.getByText('Bakery Visit').closest('[data-swipe-row]') as HTMLElement;
    const content = row.querySelector('.scenario-swipe-row__content') as HTMLElement;
    fireEvent.pointerDown(row, {
      clientX: 180,
      clientY: 20,
      pointerId: 1,
      button: 0,
      pointerType: 'touch',
    });
    fireEvent.pointerMove(row, {
      clientX: 178,
      clientY: 48,
      pointerId: 1,
      pointerType: 'touch',
    });
    fireEvent.pointerMove(row, {
      clientX: 120,
      clientY: 56,
      pointerId: 1,
      pointerType: 'touch',
    });
    expect(content.style.translate === '0px' || content.style.translate === '0px 0' || content.style.translate === '').toBe(true);
  });

  it('accepts the next swipe after a vertical drag is released outside the row', async () => {
    await openList();
    const row = screen.getByText('Bakery Visit').closest('[data-swipe-row]') as HTMLElement;
    const content = row.querySelector('.scenario-swipe-row__content') as HTMLElement;
    fireEvent.pointerDown(row, {
      clientX: 180,
      clientY: 20,
      pointerId: 1,
      button: 0,
      pointerType: 'mouse',
    });
    fireEvent.pointerMove(row, {
      clientX: 182,
      clientY: 48,
      pointerId: 1,
      pointerType: 'mouse',
    });
    fireEvent.pointerUp(window, {
      clientX: 182,
      clientY: 48,
      pointerId: 1,
      pointerType: 'mouse',
    });
    fireEvent.pointerDown(row, {
      clientX: 220,
      clientY: 20,
      pointerId: 2,
      button: 0,
      pointerType: 'mouse',
    });
    fireEvent.pointerMove(row, {
      clientX: 140,
      clientY: 20,
      pointerId: 2,
      pointerType: 'mouse',
    });
    expect(content.style.translate).toBe('-80px 0');
  });

  it('does not delete when sliding to the right', async () => {
    await openList();
    swipeRow('Bakery Visit', 80, 220);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(scenarioService.deleteScenario).not.toHaveBeenCalled();
  });

  it('does not open details after a swipe', async () => {
    await openList();
    const row = swipeRow('Bakery Visit', 220, 190);
    fireEvent.click(screen.getByText('Bakery Visit'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(row).toBeInTheDocument();
  });

  it('still opens details on a click without a swipe', async () => {
    await openList();
    fireEvent.click(screen.getByText('Bakery Visit'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('opens details on the next tap when the swipe produced no click', async () => {
    await openList();
    const row = swipeRow('Bakery Visit', 220, 190);
    fireEvent.pointerDown(row, {
      clientX: 180,
      clientY: 20,
      pointerId: 2,
      button: 0,
      pointerType: 'mouse',
    });
    fireEvent.pointerUp(row, {
      clientX: 180,
      clientY: 20,
      pointerId: 2,
      pointerType: 'mouse',
    });
    fireEvent.click(screen.getByText('Bakery Visit'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('keeps the pending confirmation when another delete starts before it settles', async () => {
    const pending = new Promise<void>(() => {});
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
      configurable: true,
      value: () => [
        {
          playState: 'running',
          finished: pending,
          effect: { getTiming: () => ({ iterations: 1 }) },
        },
      ],
    });

    try {
      await openList();
      fireEvent.click(screen.getByRole('button', { name: 'Delete scenario Bakery Visit' }));
      const dialog = await findDeleteConfirm();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

      fireEvent.click(screen.getByRole('button', { name: 'Delete scenario Hotel Check-in' }));
      expect(scenarioService.deleteScenario).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog', { name: 'Delete scenario' })).toHaveTextContent('Bakery Visit');
      expect(screen.getByText('Hotel Check-in')).toBeInTheDocument();
    } finally {
      delete (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations;
    }
  });

  it('keeps the delete status available after the last scenario is removed', async () => {
    vi.mocked(scenarioService.deleteScenario).mockResolvedValue([]);
    await openList([scenario]);
    fireEvent.click(screen.getByRole('button', { name: 'Delete scenario Bakery Visit' }));
    const dialog = await findDeleteConfirm();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(scenarioService.deleteScenario).toHaveBeenCalledWith('sc-1'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Bakery Visit deleted'));
  });
});

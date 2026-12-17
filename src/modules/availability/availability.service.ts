import type { Weekday } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import {
  includedExceptionDates,
  readExcludedDates,
  type ExceptionRepeatUnit,
} from "../../lib/scheduleExceptions.js";
import {
  checkHourlyAvailability,
  getEntityCalendarConfig,
  type HourlySlot,
} from "../../lib/calendar/index.js";

const JS_DAY_TO_WEEKDAY: Weekday[] = [
  "SUNDAY",
  "MONDAY",
  "TUESDAY",
  "WEDNESDAY",
  "THURSDAY",
  "FRIDAY",
  "SATURDAY",
];

function timeToMinutes(value: string) {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function minutesToTime(total: number) {
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/**
 * Starts every `stepMinutes` (default 30), each appointment lasts
 * `appointmentMinutes` (default 60).
 */
export function buildHourlySlots(
  workStart: string,
  workEnd: string,
  dayStartHour: number,
  stepMinutes = 30,
  appointmentMinutes = 60,
): HourlySlot[] {
  const step = Math.max(15, stepMinutes);
  const duration = Math.max(step, appointmentMinutes);
  const dayStart = dayStartHour * 60;
  let slotStart = Math.max(dayStart, timeToMinutes(workStart));
  if (slotStart % step !== 0) {
    slotStart = Math.ceil(slotStart / step) * step;
  }
  const end = timeToMinutes(workEnd);
  const slots: HourlySlot[] = [];

  while (slotStart + duration <= end) {
    slots.push({
      start: minutesToTime(slotStart),
      end: minutesToTime(slotStart + duration),
    });
    slotStart += step;
  }

  return slots;
}

export type AvailabilitySlotsInput = {
  entityId: string;
  location?: string | null;
  category?: string | null;
  date: string;
  dayStartHour?: number;
  /** Optioneel: enkel deze verkoper in de response. */
  sellerId?: string | null;
};

export type AvailabilitySellerResult = {
  sellerId: string;
  name: string;
  email: string;
  imageUrl: string;
  /** Null als de verkoper die dag niet werkt (of OFF / geen rooster). */
  workSchedule: {
    weekday: Weekday;
    startTime: string;
    endTime: string;
  } | null;
  calendarReachable: boolean;
  calendarDetail?: string;
  slots: Array<{
    start: string;
    end: string;
    label: string;
    available: boolean;
  }>;
  availableSlots: string[];
};

export type AvailabilitySlotsResult = {
  date: string;
  weekday: Weekday;
  dayStartHour: number;
  location: {
    id: string;
    name: string;
    permalink: string;
    address: string;
    imageUrl: string | null;
  } | null;
  category: { id: string; name: string; slug: string } | null;
  sellers: AvailabilitySellerResult[];
};

function normalizeOptionalSlug(value: string | null | undefined) {
  const trimmed = value?.trim().toLowerCase() || "";
  return trimmed || null;
}

export async function getAvailabilitySlots(
  input: AvailabilitySlotsInput,
): Promise<
  | { ok: true; data: AvailabilitySlotsResult }
  | { ok: false; status: number; error: string }
> {
  const calendarConfig = await getEntityCalendarConfig(input.entityId);
  if (!calendarConfig.ok) {
    return {
      ok: false,
      status: 503,
      error: calendarConfig.error,
    };
  }

  const dayStartHour = input.dayStartHour ?? 10;
  const locationPermalink = normalizeOptionalSlug(input.location);
  const categorySlug = normalizeOptionalSlug(input.category);

  let location: {
    id: string;
    name: string;
    permalink: string;
    address: string;
    imageUrl: string | null;
    entityId: string;
  } | null = null;

  if (locationPermalink) {
    location = await prisma.location.findFirst({
      where: {
        permalink: locationPermalink,
        entityId: input.entityId,
      },
      select: {
        id: true,
        name: true,
        permalink: true,
        address: true,
        imageUrl: true,
        entityId: true,
      },
    });

    if (!location) {
      return {
        ok: false,
        status: 404,
        error: `Locatie '${input.location}' niet gevonden`,
      };
    }
  }

  let category: { id: string; name: string; slug: string } | null = null;
  if (categorySlug) {
    category = await prisma.category.findFirst({
      where: {
        slug: categorySlug,
        entityId: input.entityId,
      },
      select: { id: true, name: true, slug: true },
    });

    if (!category) {
      return {
        ok: false,
        status: 404,
        error: `Categorie '${input.category}' niet gevonden`,
      };
    }
  }

  const weekday = JS_DAY_TO_WEEKDAY[new Date(`${input.date}T12:00:00`).getDay()];
  const sellerIdFilter = input.sellerId?.trim() || null;

  // Alle actieve verkopers (eventueel gefilterd op categorie / één id),
  // ook als ze die dag niet werken — die krijgen lege slots.
  const sellers = await prisma.seller.findMany({
    where: {
      active: true,
      entityId: input.entityId,
      ...(sellerIdFilter ? { id: sellerIdFilter } : {}),
      ...(category ? { categories: { some: { id: category.id } } } : {}),
    },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      email: true,
      imageUrl: true,
      primaryLocationId: true,
      schedules: {
        where: {
          weekday,
          ...(location ? { locationId: location.id } : {}),
        },
        select: {
          startTime: true,
          endTime: true,
          locationId: true,
        },
      },
      exceptions: {
        where: {
          startDate: { lte: input.date },
          endDate: { gte: input.date },
        },
        select: {
          kind: true,
          startDate: true,
          endDate: true,
          repeatEvery: true,
          repeatUnit: true,
          excludedDates: true,
          startTime: true,
          endTime: true,
          locationId: true,
        },
      },
    },
  });

  type SellerCandidate = {
    sellerId: string;
    name: string;
    email: string;
    imageUrl: string;
    workSchedule: {
      weekday: Weekday;
      startTime: string;
      endTime: string;
    } | null;
    candidateSlots: HourlySlot[];
  };

  const sellersWithSlots: SellerCandidate[] = sellers.map((seller) => {
    const coversDate = (item: {
      startDate: string;
      endDate: string;
      repeatEvery: number;
      repeatUnit: ExceptionRepeatUnit;
      excludedDates: unknown;
    }) =>
      includedExceptionDates({
        startDate: item.startDate,
        endDate: item.endDate,
        repeatEvery: item.repeatEvery,
        repeatUnit: item.repeatUnit,
        excludedDates: readExcludedDates(item.excludedDates),
      }).includes(input.date);

    const unavailable = (): SellerCandidate => ({
      sellerId: seller.id,
      name: seller.name,
      email: seller.email,
      imageUrl: seller.imageUrl,
      workSchedule: null,
      candidateSlots: [],
    });

    if (
      seller.exceptions.some((item) => item.kind === "OFF" && coversDate(item))
    ) {
      return unavailable();
    }

    const working = seller.exceptions.find(
      (item) =>
        item.kind === "WORKING" &&
        Boolean(item.startTime) &&
        Boolean(item.endTime) &&
        Boolean(item.locationId) &&
        (!location || item.locationId === location.id) &&
        coversDate(item),
    );

    const schedules = seller.schedules;
    const preferred = working
      ? {
          startTime: working.startTime!,
          endTime: working.endTime!,
        }
      : ((seller.primaryLocationId
          ? schedules.find(
              (item) => item.locationId === seller.primaryLocationId,
            )
          : null) ?? schedules[0]);

    if (!preferred) return unavailable();

    const candidateSlots = buildHourlySlots(
      preferred.startTime,
      preferred.endTime,
      dayStartHour,
    );
    return {
      sellerId: seller.id,
      name: seller.name,
      email: seller.email,
      imageUrl: seller.imageUrl,
      workSchedule: {
        weekday,
        startTime: preferred.startTime,
        endTime: preferred.endTime,
      },
      candidateSlots,
    };
  });

  const workingSellers = sellersWithSlots.filter(
    (seller) => seller.candidateSlots.length > 0,
  );

  const allCandidateSlots = [
    ...new Map(
      workingSellers
        .flatMap((seller) => seller.candidateSlots)
        .map((slot) => [`${slot.start}-${slot.end}`, slot]),
    ).values(),
  ].sort((a, b) => a.start.localeCompare(b.start));

  const calendar =
    workingSellers.length === 0 || allCandidateSlots.length === 0
      ? []
      : await checkHourlyAvailability(
          calendarConfig.config,
          workingSellers.map((seller) => seller.email),
          input.date,
          allCandidateSlots,
        );

  const byEmail = new Map(
    calendar.map((item) => [item.email.toLowerCase(), item]),
  );

  const results: AvailabilitySellerResult[] = sellersWithSlots.map((seller) => {
    if (seller.candidateSlots.length === 0) {
      return {
        sellerId: seller.sellerId,
        name: seller.name,
        email: seller.email,
        imageUrl: seller.imageUrl,
        workSchedule: null,
        calendarReachable: false,
        slots: [],
        availableSlots: [],
      };
    }

    const match = byEmail.get(seller.email.toLowerCase());
    const slotLookup = new Map(
      (match?.slots ?? []).map((slot) => [
        `${slot.start}-${slot.end}`,
        slot.available,
      ]),
    );

    const slots = seller.candidateSlots.map((slot) => ({
      start: slot.start,
      end: slot.end,
      label: `${slot.start} - ${slot.end}`,
      available: Boolean(slotLookup.get(`${slot.start}-${slot.end}`)),
    }));

    return {
      sellerId: seller.sellerId,
      name: seller.name,
      email: seller.email,
      imageUrl: seller.imageUrl,
      workSchedule: seller.workSchedule,
      calendarReachable: match?.reachable ?? false,
      calendarDetail: match?.detail,
      slots,
      availableSlots: slots
        .filter((slot) => slot.available)
        .map((slot) => slot.label),
    };
  });

  return {
    ok: true,
    data: {
      date: input.date,
      weekday,
      dayStartHour,
      location: location
        ? {
            id: location.id,
            name: location.name,
            permalink: location.permalink,
            address: location.address,
            imageUrl: location.imageUrl,
          }
        : null,
      category,
      sellers: results,
    },
  };
}

function addDaysYmd(dateYmd: string, days: number) {
  const [year, month, day] = dateYmd.split("-").map(Number);
  const next = new Date(year, month - 1, day);
  next.setDate(next.getDate() + days);
  const y = next.getFullYear();
  const m = String(next.getMonth() + 1).padStart(2, "0");
  const d = String(next.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Zoekt vanaf `fromDate` (inclusief) de eerstvolgende dag waarop de verkoper
 * minstens één vrij tijdslot heeft.
 */
export async function findNextAvailableForSeller(input: {
  entityId: string;
  sellerId: string;
  location?: string | null;
  category?: string | null;
  fromDate: string;
  maxDays?: number;
}): Promise<
  | {
      ok: true;
      date: string;
      slot: { start: string; end: string; label: string } | null;
    }
  | { ok: false; status: number; error: string }
> {
  const maxDays = Math.min(Math.max(input.maxDays ?? 60, 1), 120);

  for (let offset = 0; offset < maxDays; offset += 1) {
    const date =
      offset === 0 ? input.fromDate : addDaysYmd(input.fromDate, offset);

    const result = await getAvailabilitySlots({
      entityId: input.entityId,
      location: input.location,
      category: input.category,
      date,
      dayStartHour: 0,
      sellerId: input.sellerId,
    });

    if (!result.ok) return result;

    if (offset === 0 && result.data.sellers.length === 0) {
      return {
        ok: false,
        status: 404,
        error: "Verkoper niet gevonden",
      };
    }

    const seller = result.data.sellers.find(
      (item) => item.sellerId === input.sellerId,
    );
    const firstAvailable = seller?.slots.find((slot) => slot.available);
    if (firstAvailable) {
      return {
        ok: true,
        date,
        slot: {
          start: firstAvailable.start,
          end: firstAvailable.end,
          label: firstAvailable.label,
        },
      };
    }
  }

  return {
    ok: false,
    status: 404,
    error: "Geen beschikbaar moment gevonden in de komende periode.",
  };
}

/**
 * Validation utilities for request body validation
 * Returns typed data on success, error messages on failure
 */
import type { Metadata } from './db.js';
import { isUuid, isRecordLike } from './type-guards.js';
import { formatRecipient } from './recipient.js';
import type { Selection } from '../services/tickets.js';
import type { GuestInput } from './fulfillment.js';
import type { OrderInput } from '../services/orders.js';
import type { ProductType } from '../services/products.js';
import type { PromoInput, PromoType } from '../services/promos.js';

// ============================================================================
// Validation Result Types
// ============================================================================

export type ValidationResult<T> = { valid: true; data: T } | { valid: false; error: string };

// ============================================================================
// Primitive Type Guards
// ============================================================================

function isString(value: unknown): value is string {
	return typeof value === 'string';
}

function isNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value);
}

function isDate(value: unknown): value is string {
	return isString(value) && Number.isFinite(Date.parse(value));
}
function isTier(value: unknown): value is string {
	return isString(value) && ['general', 'vip', 'sponsor', 'stachepass'].includes(value);
}
function isPositiveCount(value: unknown): value is number {
	return isNumber(value) && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function isJson(value: unknown): value is Metadata[string] {
	return value === null || isNumber(value) || isBoolean(value) || isString(value) || (isArray(value) && value.every(isJson)) || isMetadata(value);
}

function isMetadata(value: unknown): value is Metadata {
	return isRecordLike(value) && Object.values(value).every(isJson);
}

function isBoolean(value: unknown): value is boolean {
	return typeof value === 'boolean';
}

function isArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

// ============================================================================
// Input Types for Routes (some differ slightly from service types)
// ============================================================================

// Guest input from route (createdBy and createdReason are added by route)
export type GuestCreateInput = Omit<GuestInput, 'createdBy' | 'createdReason'>;

// Guest update input (all fields optional)
export type GuestUpdateInput = {
	firstName?: string;
	lastName?: string;
	admissionTier?: string;
	status?: 'active' | 'checked_in';
	meta?: Metadata;
};

// Event input types
export type EventCreateInput = {
	id?: string;
	name: string;
	date: string | Date;
	openingSales?: string | Date | null;
	salesEnabled?: boolean;
	maxCapacity?: number | null;
	budget?: number | null;
	alcoholRevenue?: number | null;
	foodRevenue?: number | null;
	meta?: Metadata;
};

export type EventUpdateInput = {
	name?: string;
	date?: string | Date;
	status?: string;
	openingSales?: string | Date | null;
	salesEnabled?: boolean;
	maxCapacity?: number | null;
	budget?: number | null;
	alcoholRevenue?: number | null;
	foodRevenue?: number | null;
	meta?: Metadata;
};

// Product write fields. Read-only values are assigned by the service.
export type ProductCreateInput = {
	price: number;
	name: string;
	description: string;
	type: ProductType;
	maxQuantity: number | null;
	eventId?: string;
	admissionTier?: string;
	targetProductId?: string;
	promo?: boolean;
	availableFrom?: Date | null;
	availableUntil?: Date | null;
	nextTierProductId?: string | null;
	meta: Metadata;
};

export type ProductUpdateInput = {
	name?: string;
	price?: number;
	description?: string;
	status?: string;
	maxQuantity?: number | null;
	availableFrom?: Date | null;
	availableUntil?: Date | null;
	nextTierProductId?: string | null;
	meta?: Metadata;
};

// Promo input from route (createdBy is added by route)
export type PromoCreateInput = Omit<PromoInput, 'createdBy'>;

// Customer input type
export type CustomerCreateInput = {
	firstName: string;
	lastName: string;
	email: string;
	meta?: Metadata;
};

// ============================================================================
// Guest Validators
// ============================================================================

export function validateGuestCreate(body: unknown): ValidationResult<GuestCreateInput> {
	if (!isRecordLike(body)) {
		return { valid: false, error: 'Request body must be an object' };
	}

	if (!isString(body.firstName) || body.firstName.trim() === '') {
		return { valid: false, error: 'firstName is required and must be a non-empty string' };
	}

	if (!isString(body.lastName) || body.lastName.trim() === '') {
		return { valid: false, error: 'lastName is required and must be a non-empty string' };
	}

	if (!isUuid(body.eventId)) {
		return { valid: false, error: 'eventId is required and must be a string' };
	}

	if (!isTier(body.admissionTier)) {
		return { valid: false, error: 'admissionTier is required and must be a string' };
	}

	// Optional fields validation
	if (body.meta !== undefined && !isMetadata(body.meta)) {
		return { valid: false, error: 'meta must be an object if provided' };
	}

	return {
		valid: true,
		data: {
			firstName: body.firstName,
			lastName: body.lastName,
			eventId: body.eventId,
			admissionTier: body.admissionTier,
			...(body.meta !== undefined ? { meta: body.meta } : {})
		}
	};
}

export function validateGuestUpdate(body: unknown): ValidationResult<GuestUpdateInput> {
	if (!isRecordLike(body)) {
		return { valid: false, error: 'Request body must be an object' };
	}

	const data: GuestUpdateInput = {};

	if (body.firstName !== undefined) {
		if (!isString(body.firstName) || body.firstName.trim() === '') {
			return { valid: false, error: 'firstName must be a non-empty string if provided' };
		}
		data.firstName = body.firstName;
	}

	if (body.lastName !== undefined) {
		if (!isString(body.lastName) || body.lastName.trim() === '') {
			return { valid: false, error: 'lastName must be a non-empty string if provided' };
		}
		data.lastName = body.lastName;
	}

	if (body.admissionTier !== undefined) {
		if (!isTier(body.admissionTier)) {
			return { valid: false, error: 'admissionTier must be a string if provided' };
		}
		data.admissionTier = body.admissionTier;
	}

	if (body.status !== undefined) {
		if (body.status !== 'active' && body.status !== 'checked_in') {
			return { valid: false, error: 'status must be "active" or "checked_in" if provided' };
		}
		data.status = body.status;
	}

	if (body.meta !== undefined) {
		if (!isMetadata(body.meta)) {
			return { valid: false, error: 'meta must be an object if provided' };
		}
		data.meta = body.meta;
	}

	return { valid: true, data };
}

// ============================================================================
// Event Validators
// ============================================================================

export function validateEventCreate(body: unknown): ValidationResult<EventCreateInput> {
	if (!isRecordLike(body)) {
		return { valid: false, error: 'Request body must be an object' };
	}

	if (!isString(body.name) || body.name.trim() === '') {
		return { valid: false, error: 'name is required and must be a non-empty string' };
	}

	if (!isDate(body.date)) {
		return { valid: false, error: 'date is required' };
	}

	const data: EventCreateInput = {
		name: body.name,
		date: body.date
	};

	// Optional fields
	if (body.id !== undefined) {
		if (!isUuid(body.id)) {
			return { valid: false, error: 'id must be a string if provided' };
		}
		data.id = body.id;
	}

	if (body.openingSales !== undefined) {
		if (body.openingSales !== null && !isDate(body.openingSales)) return { valid: false, error: 'Invalid openingSales' };
		data.openingSales = body.openingSales;
	}

	if (body.salesEnabled !== undefined) {
		if (!isBoolean(body.salesEnabled)) {
			return { valid: false, error: 'salesEnabled must be a boolean if provided' };
		}
		data.salesEnabled = body.salesEnabled;
	}

	if (body.maxCapacity !== undefined && body.maxCapacity !== null) {
		if (!isNumber(body.maxCapacity) || !Number.isInteger(body.maxCapacity) || body.maxCapacity < 0 || body.maxCapacity > 2147483647) {
			return { valid: false, error: 'maxCapacity must be a number if provided' };
		}
		data.maxCapacity = body.maxCapacity;
	}

	if (body.budget !== undefined && body.budget !== null) {
		if (!isNumber(body.budget)) {
			return { valid: false, error: 'budget must be a number if provided' };
		}
		data.budget = body.budget;
	}

	if (body.alcoholRevenue !== undefined && body.alcoholRevenue !== null) {
		if (!isNumber(body.alcoholRevenue)) {
			return { valid: false, error: 'alcoholRevenue must be a number if provided' };
		}
		data.alcoholRevenue = body.alcoholRevenue;
	}

	if (body.foodRevenue !== undefined && body.foodRevenue !== null) {
		if (!isNumber(body.foodRevenue)) {
			return { valid: false, error: 'foodRevenue must be a number if provided' };
		}
		data.foodRevenue = body.foodRevenue;
	}

	if (body.meta !== undefined) {
		if (!isMetadata(body.meta)) {
			return { valid: false, error: 'meta must be an object if provided' };
		}
		data.meta = body.meta;
	}

	return { valid: true, data };
}

export function validateEventUpdate(body: unknown): ValidationResult<EventUpdateInput> {
	if (!isRecordLike(body)) {
		return { valid: false, error: 'Request body must be an object' };
	}

	const data: EventUpdateInput = {};

	if (body.name !== undefined) {
		if (!isString(body.name) || body.name.trim() === '') {
			return { valid: false, error: 'name must be a non-empty string if provided' };
		}
		data.name = body.name;
	}

	if (body.date !== undefined) {
		if (!isDate(body.date)) return { valid: false, error: 'Invalid date' };
		data.date = body.date;
	}

	if (body.status !== undefined) {
		if (body.status !== 'active' && body.status !== 'archived') {
			return { valid: false, error: 'status must be a string if provided' };
		}
		data.status = body.status;
	}

	if (body.openingSales !== undefined) {
		if (body.openingSales !== null && !isDate(body.openingSales)) return { valid: false, error: 'Invalid openingSales' };
		data.openingSales = body.openingSales;
	}

	if (body.salesEnabled !== undefined) {
		if (!isBoolean(body.salesEnabled)) {
			return { valid: false, error: 'salesEnabled must be a boolean if provided' };
		}
		data.salesEnabled = body.salesEnabled;
	}

	if (body.maxCapacity !== undefined) {
		if (body.maxCapacity !== null && (!isNumber(body.maxCapacity) || !Number.isInteger(body.maxCapacity) || body.maxCapacity < 0 || body.maxCapacity > 2147483647)) {
			return { valid: false, error: 'maxCapacity must be a number or null if provided' };
		}
		data.maxCapacity = body.maxCapacity;
	}

	if (body.budget !== undefined) {
		if (body.budget !== null && !isNumber(body.budget)) {
			return { valid: false, error: 'budget must be a number or null if provided' };
		}
		data.budget = body.budget;
	}

	if (body.alcoholRevenue !== undefined) {
		if (body.alcoholRevenue !== null && !isNumber(body.alcoholRevenue)) {
			return { valid: false, error: 'alcoholRevenue must be a number or null if provided' };
		}
		data.alcoholRevenue = body.alcoholRevenue;
	}

	if (body.foodRevenue !== undefined) {
		if (body.foodRevenue !== null && !isNumber(body.foodRevenue)) {
			return { valid: false, error: 'foodRevenue must be a number or null if provided' };
		}
		data.foodRevenue = body.foodRevenue;
	}

	if (body.meta !== undefined) {
		if (!isMetadata(body.meta)) {
			return { valid: false, error: 'meta must be an object if provided' };
		}
		data.meta = body.meta;
	}

	return { valid: true, data };
}

// ============================================================================
// Product Validators
// ============================================================================

const validProductTypes: ProductType[] = ['ticket', 'upgrade', 'bundle-ticket', 'accomodation'];

function isProductType(value: unknown): value is ProductType {
	return validProductTypes.some(type => value === type);
}

function validateProductSchedule(body: Record<string, unknown>): ValidationResult<Pick<ProductUpdateInput, 'availableFrom' | 'availableUntil' | 'nextTierProductId'>> {
	const data: Pick<ProductUpdateInput, 'availableFrom' | 'availableUntil' | 'nextTierProductId'> = {};
	for (const field of ['availableFrom', 'availableUntil'] as const) {
		const value = body[field];
		if (value === undefined) continue;
		if (value === null) {
			data[field] = null;
			continue;
		}

		if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) || !Number.isFinite(Date.parse(value))) {
			return { valid: false, error: `${field} must be an ISO 8601 timestamp with a timezone or null` };
		}
		data[field] = new Date(value);
	}

	if (data.availableFrom && data.availableUntil && data.availableFrom >= data.availableUntil) {
		return { valid: false, error: 'availableFrom must be before availableUntil' };
	}

	if (body.nextTierProductId !== undefined) {
		if (body.nextTierProductId !== null && (typeof body.nextTierProductId !== 'string' || !isUuid(body.nextTierProductId))) {
			return { valid: false, error: 'nextTierProductId must be a UUID or null' };
		}
		data.nextTierProductId = body.nextTierProductId;
	}
	return { valid: true, data };
}

export function validateProductCreate(body: unknown): ValidationResult<ProductCreateInput> {
	if (!isRecordLike(body)) {
		return { valid: false, error: 'Request body must be an object' };
	}

	if (!isNumber(body.price) || body.price < 0) {
		return { valid: false, error: 'price is required and must be a number' };
	}

	if (!isString(body.name) || body.name.trim() === '') {
		return { valid: false, error: 'name is required and must be a non-empty string' };
	}

	if (!isString(body.description)) {
		return { valid: false, error: 'description is required and must be a string' };
	}

	if (!isProductType(body.type)) {
		return { valid: false, error: `type is required and must be one of: ${validProductTypes.join(', ')}` };
	}

	// Conditional requirements based on type
	if (body.type === 'ticket' && (!isUuid(body.eventId) || !isTier(body.admissionTier))) {
		return { valid: false, error: 'eventId and admissionTier are required for ticket type' };
	}

	if (body.type === 'upgrade' && (!isUuid(body.targetProductId) || !isTier(body.admissionTier))) {
		return { valid: false, error: 'targetProductId and admissionTier are required for upgrade type' };
	}

	if (body.type === 'bundle-ticket' && (!isUuid(body.eventId) || !isUuid(body.targetProductId) || !isTier(body.admissionTier))) {
		return { valid: false, error: 'eventId, targetProductId, and admissionTier are required for bundle-ticket type' };
	}

	if (body.type === 'accomodation' && (!isUuid(body.eventId) || !isTier(body.admissionTier))) {
		return { valid: false, error: 'eventId and admissionTier are required for accomodation type' };
	}

	const data: ProductCreateInput = {
		price: body.price,
		name: body.name,
		description: body.description,
		type: body.type,
		maxQuantity: null,
		meta: {}
	};

	// Optional fields
	if (body.maxQuantity !== undefined && body.maxQuantity !== null) {
		if (!isNumber(body.maxQuantity) || !Number.isInteger(body.maxQuantity) || body.maxQuantity < 0 || body.maxQuantity > 2147483647) {
			return { valid: false, error: 'maxQuantity must be a number if provided' };
		}
		data.maxQuantity = body.maxQuantity;
	}

	if (body.eventId !== undefined) {
		if (!isUuid(body.eventId)) return { valid: false, error: 'Invalid eventId' };
		data.eventId = body.eventId;
	}

	if (body.admissionTier !== undefined) {
		if (!isTier(body.admissionTier)) return { valid: false, error: 'Invalid admissionTier' };
		data.admissionTier = body.admissionTier;
	}

	if (body.targetProductId !== undefined) {
		if (!isUuid(body.targetProductId)) return { valid: false, error: 'Invalid targetProductId' };
		data.targetProductId = body.targetProductId;
	}

	if (body.promo !== undefined) {
		if (!isBoolean(body.promo)) {
			return { valid: false, error: 'promo must be a boolean if provided' };
		}
		data.promo = body.promo;
	}

	if (body.meta !== undefined) {
		if (!isMetadata(body.meta)) {
			return { valid: false, error: 'meta must be an object if provided' };
		}
		data.meta = body.meta;
	}

	const schedule = validateProductSchedule(body);
	return schedule.valid ? { valid: true, data: { ...data, ...schedule.data } } : schedule;
}

export function validateProductUpdate(body: unknown): ValidationResult<ProductUpdateInput> {
	if (!isRecordLike(body)) {
		return { valid: false, error: 'Request body must be an object' };
	}

	const data: ProductUpdateInput = {};

	if (body.name !== undefined) {
		if (!isString(body.name) || body.name.trim() === '') {
			return { valid: false, error: 'name must be a non-empty string if provided' };
		}
		data.name = body.name;
	}

	if (body.price !== undefined) {
		if (!isNumber(body.price) || body.price < 0) {
			return { valid: false, error: 'price must be a number if provided' };
		}
		data.price = body.price;
	}

	if (body.description !== undefined) {
		if (!isString(body.description)) {
			return { valid: false, error: 'description must be a string if provided' };
		}
		data.description = body.description;
	}

	if (body.status !== undefined) {
		if (body.status !== 'active' && body.status !== 'archived' && body.status !== 'inactive') {
			return { valid: false, error: 'status must be a string if provided' };
		}
		data.status = body.status;
	}

	if (body.maxQuantity !== undefined) {
		if (body.maxQuantity !== null && (!isNumber(body.maxQuantity) || !Number.isInteger(body.maxQuantity) || body.maxQuantity < 0 || body.maxQuantity > 2147483647)) {
			return { valid: false, error: 'maxQuantity must be a number or null if provided' };
		}
		data.maxQuantity = body.maxQuantity;
	}

	if (body.meta !== undefined) {
		if (!isMetadata(body.meta)) {
			return { valid: false, error: 'meta must be an object if provided' };
		}
		data.meta = body.meta;
	}

	const schedule = validateProductSchedule(body);
	return schedule.valid ? { valid: true, data: { ...data, ...schedule.data } } : schedule;
}

// ============================================================================
// Promo Validators
// ============================================================================

const validPromoTypes: PromoType[] = ['single-use', 'coupon'];

function isPromoType(value: unknown): value is PromoType {
	return validPromoTypes.some(type => value === type);
}

export function validatePromoCreate(body: unknown): ValidationResult<PromoCreateInput> {
	if (!isRecordLike(body)) {
		return { valid: false, error: 'Request body must be an object' };
	}

	if (!isPromoType(body.type)) {
		return { valid: false, error: `type is required and must be one of: ${validPromoTypes.join(', ')}` };
	}

	if (!isUuid(body.productId)) {
		return { valid: false, error: 'productId is required and must be a string' };
	}

	if (body.meta !== undefined && !isMetadata(body.meta)) {
		return { valid: false, error: 'meta must be an object if provided' };
	}

	// Conditional requirements for single-use
	if (body.type === 'single-use') {
		if (!isNumber(body.price) || body.price < 0) {
			return { valid: false, error: 'price is required for single-use promos and must be a number' };
		}
		if (!isString(body.recipientName) || body.recipientName.trim() === '') {
			return { valid: false, error: 'recipientName is required for single-use promos and must be a non-empty string' };
		}
		if (body.price === 0) {
			if (!isString(body.recipientEmail) || body.recipientEmail.trim() === '') {
				return { valid: false, error: 'recipientEmail is required for comp (price 0) single-use promos' };
			}
			if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.recipientEmail)) {
				return { valid: false, error: 'recipientEmail must be a valid email address' };
			}
		}
		if (body.productQuantity !== undefined) {
			if (!isPositiveCount(body.productQuantity)) {
				return { valid: false, error: 'productQuantity must be a number greater than or equal to 1 for single-use promos' };
			}
		}
	}

	if (body.type === 'coupon' && (body.flatDiscount === undefined) === (body.percentDiscount === undefined)) return { valid: false, error: 'Expected one coupon discount' };
	const data: PromoCreateInput = {
		type: body.type,
		productId: body.productId,
		meta: body.meta === undefined ? {} : body.meta
	};

	// Optional/conditional fields
	if (body.price !== undefined) {
		if (!isNumber(body.price) || body.price < 0) {
			return { valid: false, error: 'price must be a number if provided' };
		}
		data.price = body.price;
	}

	if (body.flatDiscount !== undefined) {
		if (!isNumber(body.flatDiscount) || body.flatDiscount <= 0) {
			return { valid: false, error: 'flatDiscount must be a number if provided' };
		}
		data.flatDiscount = body.flatDiscount;
	}

	if (body.percentDiscount !== undefined) {
		if (!isNumber(body.percentDiscount) || body.percentDiscount <= 0 || body.percentDiscount > 100) {
			return { valid: false, error: 'percentDiscount must be a number if provided' };
		}
		data.percentDiscount = body.percentDiscount;
	}

	if (body.productQuantity !== undefined) {
		if (!isPositiveCount(body.productQuantity)) return { valid: false, error: 'Invalid productQuantity' };
		data.productQuantity = body.productQuantity;
	}

	if (body.maxUses !== undefined) {
		if (!isPositiveCount(body.maxUses)) {
			return { valid: false, error: 'maxUses must be a number if provided' };
		}
		data.maxUses = body.maxUses;
	}

	if (body.recipientName !== undefined) {
		if (!isString(body.recipientName)) return { valid: false, error: 'Invalid recipientName' };
		data.recipientName = body.recipientName;
	}

	if (body.recipientEmail !== undefined) {
		if (!isString(body.recipientEmail) || !formatRecipient('', '', body.recipientEmail)) return { valid: false, error: 'Invalid recipientEmail' };
		data.recipientEmail = body.recipientEmail;
	}

	return { valid: true, data };
}

// ============================================================================
// Customer Validators
// ============================================================================

export function validateCustomerCreate(body: unknown): ValidationResult<CustomerCreateInput> {
	if (!isRecordLike(body)) {
		return { valid: false, error: 'Request body must be an object' };
	}

	if (!isString(body.firstName) || body.firstName.trim() === '') {
		return { valid: false, error: 'firstName is required and must be a non-empty string' };
	}

	if (!isString(body.lastName) || body.lastName.trim() === '') {
		return { valid: false, error: 'lastName is required and must be a non-empty string' };
	}

	if (!isString(body.email) || body.email.trim() === '') {
		return { valid: false, error: 'email is required and must be a non-empty string' };
	}

	if (!validContact(body.firstName, body.lastName, body.email)) return { valid: false, error: 'Invalid contact' };
	const data: CustomerCreateInput = {
		firstName: body.firstName,
		lastName: body.lastName,
		email: body.email
	};

	if (body.meta !== undefined) {
		if (!isMetadata(body.meta)) {
			return { valid: false, error: 'meta must be an object if provided' };
		}
		data.meta = body.meta;
	}

	return { valid: true, data };
}

// ============================================================================
// Order Validators (Most Critical)
// ============================================================================

export function validateOrderCreate(body: unknown): ValidationResult<OrderInput> {
	if (!isRecordLike(body)) {
		return { valid: false, error: 'Request body must be an object' };
	}

	// Validate paymentMethodNonce
	if (!isString(body.paymentMethodNonce) || body.paymentMethodNonce.trim() === '') {
		return { valid: false, error: 'paymentMethodNonce is required and must be a non-empty string' };
	}

	// Validate cart
	if (!isArray(body.cart)) {
		return { valid: false, error: 'cart is required and must be an array' };
	}

	if (body.cart.length === 0) {
		return { valid: false, error: 'cart must contain at least one item' };
	}

	const validatedCart: { productId: string; quantity: number }[] = [];
	for (let i = 0; i < body.cart.length; i++) {
		const item = body.cart[i];
		if (!isRecordLike(item)) {
			return { valid: false, error: `cart[${i}] must be an object` };
		}
		if (!isUuid(item.productId)) {
			return { valid: false, error: `cart[${i}].productId is required and must be a string` };
		}
		if (!isNumber(item.quantity) || !Number.isSafeInteger(item.quantity) || item.quantity < 1) {
			return { valid: false, error: `cart[${i}].quantity is required and must be a positive integer` };
		}
		if (validatedCart.some(existing => existing.productId === item.productId)) {
			return { valid: false, error: 'cart must not contain duplicate products' };
		}
		validatedCart.push({
			productId: item.productId,
			quantity: item.quantity
		});
	}

	// Validate customer
	if (!isRecordLike(body.customer)) {
		return { valid: false, error: 'customer is required and must be an object' };
	}

	if (!isString(body.customer.firstName) || body.customer.firstName.trim() === '') {
		return { valid: false, error: 'customer.firstName is required and must be a non-empty string' };
	}

	if (!isString(body.customer.lastName) || body.customer.lastName.trim() === '') {
		return { valid: false, error: 'customer.lastName is required and must be a non-empty string' };
	}

	if (!isString(body.customer.email) || body.customer.email.trim() === '') {
		return { valid: false, error: 'customer.email is required and must be a non-empty string' };
	}

	if (!validContact(body.customer.firstName, body.customer.lastName, body.customer.email)) return { valid: false, error: 'Invalid contact' };
	const data: OrderInput = {
		marketingOptIn: body.customer.marketingOptIn === true,
		paymentMethodNonce: body.paymentMethodNonce,
		cart: validatedCart,
		customer: {
			firstName: body.customer.firstName,
			lastName: body.customer.lastName,
			email: body.customer.email
		}
	};

	// Optional fields
	if (body.deviceData !== undefined) {
		if (!isString(body.deviceData) || body.deviceData.length === 0 || body.deviceData.length > 10000) {
			return { valid: false, error: 'deviceData must be a non-empty string of at most 10000 characters' };
		}
		data.deviceData = body.deviceData;
	}
	if (body.promoId !== undefined) {
		if (!isUuid(body.promoId)) {
			return { valid: false, error: 'promoId must be a string if provided' };
		}
		data.promoId = body.promoId;
	}

	if (body.targetGuestId !== undefined) {
		if (!isUuid(body.targetGuestId)) {
			return { valid: false, error: 'targetGuestId must be a string if provided' };
		}
		data.targetGuestId = body.targetGuestId;
	}

	return { valid: true, data };
}

// ============================================================================
// Transfer Tickets Validator
// ============================================================================

export type TransferTicketsInput = {
	transferee: {
		email: string;
		firstName: string;
		lastName: string;
	};
	guestIds: string[];
};

function validContact(firstName: string, lastName: string, email: string): boolean {
	return firstName.length <= 128 && lastName.length <= 128 && email.length <= 256 && !!formatRecipient(firstName, lastName, email);
}
export function validateTransferTickets(body: unknown): ValidationResult<TransferTicketsInput> {
	if (!isRecordLike(body) || !isArray(body.guestIds) || !body.guestIds.length || !body.guestIds.every(isUuid)) return { valid: false, error: 'Invalid guest selection' };
	const contact = validateCustomerCreate(body.transferee);
	if (!contact.valid) return contact;
	return { valid: true, data: { transferee: contact.data, guestIds: body.guestIds.map(id => id.toLowerCase()) } };
}

export function validateCustomerTransfer(body: unknown): ValidationResult<{ tickets: Selection[]; orderToken: string; transferee: CustomerCreateInput }> {
	if (!isRecordLike(body) || !isString(body.orderToken) || !body.orderToken || !isArray(body.tickets) || !body.tickets.length) return { valid: false, error: 'Invalid transfer' };
	const tickets: Selection[] = [];
	for (const ticket of body.tickets) {
		if (!isRecordLike(ticket) || !isUuid(ticket.orderId) || !isUuid(ticket.id)) return { valid: false, error: 'Invalid ticket' };
		tickets.push({ orderId: ticket.orderId.toLowerCase(), id: ticket.id.toLowerCase() });
	}
	const contact = validateCustomerCreate(body.transferee);
	if (!contact.valid) return contact;
	return { valid: true, data: { orderToken: body.orderToken, tickets, transferee: contact.data } };
}

export function validateToken(body: unknown, field: 'ticketToken' | 'token' | 'refreshToken'): ValidationResult<string> {
	const token = isRecordLike(body) ? body[field] : undefined;
	if (!isString(token) || !token.trim()) return { valid: false, error: 'Missing token' };
	if (field === 'token' && isRecordLike(body) && body.authority !== 'google') return { valid: false, error: 'Unsupported authentication authority' };
	return { valid: true, data: token };
}

export function validateClientError(body: unknown): ValidationResult<{ name: string; lineno?: number; colno?: number }> {
	if (!isRecordLike(body) || !isString(body.message)) return { valid: false, error: 'Missing error message' };
	// Paths, messages and stack traces can contain buyer links. Only record diagnostic metadata.
	return {
		valid: true,
		data: {
			name: isString(body.name) && /^[a-zA-Z]+Error$/.test(body.name) ? body.name : 'Error',
			...(isNumber(body.lineno) && { lineno: body.lineno }),
			...(isNumber(body.colno) && { colno: body.colno })
		}
	};
}

const sortColumns = {
	orders: ['id', 'created', 'amount', 'customer_id', 'promo_id', 'parent_order_id', 'status', 'meta'],
	transactions: ['id', 'created', 'amount', 'order_id', 'processor_transaction_id', 'processor_created_at', 'processor', 'parent_transaction_id', 'type', 'meta'],
	guests: ['id', 'created', 'updated', 'first_name', 'last_name', 'admission_tier', 'status', 'created_reason', 'event_id', 'order_id', 'check_in_time', 'updated_by', 'created_by', 'meta']
};
type Filters = {
	eventId?: string;
	productId?: string;
	orderId?: string;
	status?: string;
	type?: string;
	createdReason?: string;
	admissionTier?: string;
	limit?: number;
	orderBy?: string;
	sort?: 'asc' | 'desc';
};
export function validateFilters(resource: keyof typeof sortColumns | 'products' | 'promos' | 'events', query: Record<string, unknown>): ValidationResult<Filters> {
	const data: Filters = {};
	const invalid = { valid: false, error: 'Invalid list filter' } as const;
	for (const key of ['eventId', 'productId', 'orderId'] as const) {
		const value = query[key];
		if (value === undefined) continue;
		if (!isUuid(value)) return invalid;
		data[key] = value;
	}
	const { type, status, admissionTier, createdReason, orderBy, limit, sort } = query;
	if (status !== undefined) {
		if (!isString(status) || !(resource === 'events' ? ['active', 'archived'] : ['complete', 'canceled', 'transferred']).includes(status)) return invalid;
		data.status = status;
	}
	if (type !== undefined) {
		if (!isString(type) || !(resource === 'products' ? [...validProductTypes, 'fee', 'donation'] : ['sale', 'refund', 'void']).includes(type)) return invalid;
		data.type = type;
	}
	if (admissionTier !== undefined) {
		if (!isTier(admissionTier)) return invalid;
		data.admissionTier = admissionTier;
	}
	if (createdReason !== undefined) {
		if (!isString(createdReason) || !['purchase', 'comp', 'transfer'].includes(createdReason)) return invalid;
		data.createdReason = createdReason;
	}
	if (resource === 'guests' || resource === 'orders' || resource === 'transactions') {
		if (orderBy !== undefined) {
			if (!isString(orderBy)) return invalid;
			const column = orderBy.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
			if (!sortColumns[resource].includes(column)) return invalid;
			data.orderBy = column;
		}
		if (limit !== undefined) {
			if (!isString(limit) || !isPositiveCount(Number(limit))) return invalid;
			data.limit = Number(limit);
		}
		if (sort !== undefined) {
			if (sort !== 'asc' && sort !== 'desc') return invalid;
			data.sort = sort;
		}
	}
	return { valid: true, data };
}

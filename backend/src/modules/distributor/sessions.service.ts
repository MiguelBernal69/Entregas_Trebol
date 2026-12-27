import prisma from '../../prisma/client'

/**
 * Abre una nueva sesión de distribución (por carga).
 * Un distribuidor puede tener múltiples sesiones históricas, pero solo una activa.
 */
export const openSession = async (distributorId: number) => {
    // Verificar que no tenga una sesión activa
    const existing = await prisma.distributionSession.findFirst({
        where: { distributorId, status: 'activa' }
    })

    if (existing) {
        throw new Error('Ya tienes una sesión de distribución activa. Ciérrala antes de abrir otra.')
    }

    return prisma.distributionSession.create({
        data: { distributorId }
    })
}

/**
 * Obtiene la sesión activa del distribuidor (o null)
 */
export const getActiveSession = async (distributorId: number) => {
    const session = await prisma.distributionSession.findFirst({
        where: { distributorId, status: 'activa' },
        include: {
            distributor: { select: { id: true, name: true } }
        }
    })

    return session // puede ser null
}

/**
 * Calcula el reporte de la sesión activa:
 * - Productos vendidos (entregados + entrega_parcial)
 * - Productos devueltos (diferencia quantity - deliveredQuantity)
 * - Dinero recaudado
 * - Puntos de entrega visitados
 * - Stock restante en camioneta (pedidos aún asignados)
 */
export const getSessionReport = async (distributorId: number) => {
    const session = await prisma.distributionSession.findFirst({
        where: { distributorId, status: 'activa' }
    })

    if (!session) {
        throw new Error('No tienes una sesión activa')
    }

    // Pedidos desde que se abrió la sesión
    const orders = await prisma.order.findMany({
        where: {
            distributorId,
            OR: [
                { status: 'asignado' },
                {
                    status: { in: ['entregado', 'entrega_parcial'] },
                    deliveredAt: { gte: session.openedAt }
                }
            ]
        },
        include: {
            client: { select: { id: true, name: true, address: true } },
            items: {
                include: {
                    product: { select: { id: true, name: true, unit: true, category: true } }
                }
            }
        }
    })

    // Métricas
    let totalRecaudado = 0
    let totalPendienteCobro = 0
    let puntosEntregados = 0
    let pedidosPendientes = 0
    const dineroPorTipo: Record<string, { category: string; recaudado: number; pendiente: number; esperado: number }> = {}
    const productosVendidos: Record<string, { name: string; unit: string; category: string; cantidadPedida: number; cantidadEntregada: number; cantidadDevuelta: number; monto: number }> = {}
    const stockEnCamioneta: Record<string, { name: string; unit: string; category: string; cantidad: number }> = {}

    for (const order of orders) {
        const status = order.status

        if (status === 'entregado' || status === 'entrega_parcial') {
            puntosEntregados++

            // Calcular el dinero realmente cobrado en este pedido (subtotal entregado menos descuento)
            const orderSubtotalEntregado = order.items
                .filter(i => !i.isBonification)
                .reduce((sum, i) => sum + (i.deliveredQuantity ?? i.quantity) * i.unitPrice, 0)
            const orderNetoRecaudado = Math.max(0, orderSubtotalEntregado - (order.discount || 0))
            totalRecaudado += orderNetoRecaudado
            const ratioEntregado = orderSubtotalEntregado > 0 ? orderNetoRecaudado / orderSubtotalEntregado : 1

            for (const item of order.items) {
                const isBoni = item.isBonification === true
                const delivered = item.deliveredQuantity ?? item.quantity
                const devuelto = item.quantity - delivered
                const monto = isBoni ? 0 : delivered * item.unitPrice
                const cat = item.product.category || 'General'

                if (!dineroPorTipo[cat]) {
                    dineroPorTipo[cat] = { category: cat, recaudado: 0, pendiente: 0, esperado: 0 }
                }
                dineroPorTipo[cat].recaudado += monto * ratioEntregado

                // Mantener identificador separado para bonificaciones para no mezclar unidades pagadas con regalos
                const key = isBoni ? `[BONIF] ${item.product.name}` : item.product.name
                const displayName = isBoni ? `🎁 ${item.product.name} (Bonificación)` : item.product.name

                if (!productosVendidos[key]) {
                    productosVendidos[key] = {
                        name: displayName,
                        unit: item.product.unit,
                        category: item.product.category || 'General',
                        cantidadPedida: 0,
                        cantidadEntregada: 0,
                        cantidadDevuelta: 0,
                        monto: 0
                    }
                }
                productosVendidos[key].cantidadPedida += item.quantity
                productosVendidos[key].cantidadEntregada += delivered
                productosVendidos[key].cantidadDevuelta += devuelto
                productosVendidos[key].monto = Math.round((productosVendidos[key].monto + monto) * 100) / 100

                // Si hubo devolución en cliente, las unidades vuelven al stock físico en camioneta
                if (devuelto > 0) {
                    const truckKey = key
                    const truckName = displayName
                    if (!stockEnCamioneta[truckKey]) {
                        stockEnCamioneta[truckKey] = {
                            name: truckName,
                            unit: item.product.unit,
                            category: item.product.category || 'General',
                            cantidad: 0
                        }
                    }
                    stockEnCamioneta[truckKey].cantidad += devuelto
                }
            }
        } else if (status === 'asignado') {
            pedidosPendientes++

            const orderSubtotalPendiente = order.items
                .filter(i => !i.isBonification)
                .reduce((sum, i) => sum + i.quantity * i.unitPrice, 0)
            const orderNetoPendiente = Math.max(0, orderSubtotalPendiente - (order.discount || 0))
            totalPendienteCobro += orderNetoPendiente
            const ratioPendiente = orderSubtotalPendiente > 0 ? orderNetoPendiente / orderSubtotalPendiente : 1

            for (const item of order.items) {
                const isBoni = item.isBonification === true
                const cat = item.product.category || 'General'
                if (!dineroPorTipo[cat]) {
                    dineroPorTipo[cat] = { category: cat, recaudado: 0, pendiente: 0, esperado: 0 }
                }
                if (!isBoni) {
                    dineroPorTipo[cat].pendiente += (item.quantity * item.unitPrice) * ratioPendiente
                }
                const truckKey = isBoni ? `[BONIF] ${item.product.name}` : item.product.name
                const truckDisplayName = isBoni ? `🎁 ${item.product.name} (Bonificación)` : item.product.name

                if (!stockEnCamioneta[truckKey]) {
                    stockEnCamioneta[truckKey] = {
                        name: truckDisplayName,
                        unit: item.product.unit,
                        category: item.product.category || 'General',
                        cantidad: 0
                    }
                }
                stockEnCamioneta[truckKey].cantidad += item.quantity
            }
        }
    }

    totalRecaudado = Math.round(totalRecaudado * 100) / 100
    totalPendienteCobro = Math.round(totalPendienteCobro * 100) / 100
    const totalEsperado = Math.round((totalRecaudado + totalPendienteCobro) * 100) / 100
    const dineroPorTipoList = Object.values(dineroPorTipo)
        .map(d => ({
            category: d.category,
            recaudado: Math.round(d.recaudado * 100) / 100,
            pendiente: Math.round(d.pendiente * 100) / 100,
            esperado: Math.round((d.recaudado + d.pendiente) * 100) / 100
        }))
        .sort((a, b) => a.category.localeCompare(b.category))

    return {
        session: {
            id: session.id,
            openedAt: session.openedAt,
            status: session.status
        },
        resumen: {
            totalRecaudado,
            totalPendienteCobro,
            totalEsperado,
            dineroPorTipo: dineroPorTipoList,
            puntosEntregados,
            pedidosPendientes,
            totalPedidos: orders.length
        },
        productosVendidos: Object.values(productosVendidos),
        stockEnCamioneta: Object.values(stockEnCamioneta),
        pedidos: orders.map(o => ({
            id: o.id,
            status: o.status,
            client: o.client,
            items: o.items.map(i => ({
                productName: i.product.name,
                unit: i.product.unit,
                quantity: i.quantity,
                deliveredQuantity: i.deliveredQuantity,
                unitPrice: i.unitPrice
            }))
        }))
    }
}

/**
 * Admin cierra una sesión de distribución.
 * Guarda un snapshot del reporte al momento del cierre.
 */
export const closeSession = async (sessionId: number, adminId?: number, notes?: string) => {
    const session = await prisma.distributionSession.findUnique({
        where: { id: sessionId }
    })

    if (!session) throw new Error('Sesión no encontrada')
    if (session.status === 'cerrada') throw new Error('La sesión ya está cerrada')

    // 1. REGLA ESTRICTA: No se puede cerrar la jornada hasta que TODOS los puntos estén entregados o resueltos
    const pendingOrders = await prisma.order.count({
        where: {
            distributorId: session.distributorId,
            status: 'asignado'
        }
    })

    if (pendingOrders > 0) {
        throw new Error(`No se puede cerrar la jornada: aún quedan ${pendingOrders} pedido(s) pendientes por entregar o anular. Todos los puntos deben estar entregados o anulados antes de cerrar.`)
    }

    // Generar reporte para el snapshot histórico antes de cerrar
    const report = await getSessionReport(session.distributorId)

    const updatedSession = await prisma.distributionSession.update({
        where: { id: sessionId },
        data: {
            status: 'cerrada',
            closedAt: new Date(),
            ...(adminId && { closedByAdminId: adminId }),
            notes,
            snapshotData: report as any
        },
        include: {
            distributor: { select: { id: true, name: true } },
            closedByAdmin: { select: { id: true, name: true } }
        }
    })

    return updatedSession
}

/**
 * Lista todas las sesiones (para admin) con filtros opcionales
 */
export const getAllSessions = async (filters?: {
    distributorId?: number
    status?: 'activa' | 'cerrada'
}) => {
    return prisma.distributionSession.findMany({
        where: {
            ...(filters?.distributorId && { distributorId: filters.distributorId }),
            ...(filters?.status && { status: filters.status })
        },
        include: {
            distributor: { select: { id: true, name: true } },
            closedByAdmin: { select: { id: true, name: true } }
        },
        orderBy: { openedAt: 'desc' }
    })
}

/**
 * Obtiene una sesión por ID con su snapshot
 */
export const getSessionById = async (sessionId: number) => {
    const session = await prisma.distributionSession.findUnique({
        where: { id: sessionId },
        include: {
            distributor: { select: { id: true, name: true } },
            closedByAdmin: { select: { id: true, name: true } }
        }
    })

    if (!session) throw new Error('Sesión no encontrada')

    // Si está activa, generar reporte en vivo
    if (session.status === 'activa') {
        const liveReport = await getSessionReport(session.distributorId)
        return { ...session, liveReport }
    }

    return session
}

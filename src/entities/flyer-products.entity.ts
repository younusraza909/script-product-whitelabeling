import {
    Entity,
    Column,
    PrimaryGeneratedColumn,
    ManyToMany,
    JoinTable,
    CreateDateColumn,
    UpdateDateColumn,
    Index,
} from 'typeorm';
import { FlyerCategory } from './flyer-categories.entity';

@Entity('flyer_products')
@Index(['name'])
@Index(['name', 'region'])
@Index(['region'])
@Index('IDX_flyer_products_product_region', ['flyer_product_id', 'region'], {
    unique: true,
})
export class FlyerProduct {
    @PrimaryGeneratedColumn() id: number;

    @Column({ type: 'varchar', name: 'flyer_product_id', length: 15 })
    flyer_product_id: string;

    @Column({ type: 'varchar' }) name: string;

    @Column({ type: 'text' }) description: string;

    @Column({ type: 'text', name: 'description_html' }) descriptionHtml: string;

    @Column({ type: 'varchar', length: 30 }) type: string;

    @Column({ type: 'varchar', name: 'image_url' }) imageUrl: string;

    @Column({ type: 'boolean', name: 'simple_product' }) simpleProduct: boolean;

    @Column({ type: 'boolean', name: 'has_variant' }) hasVariant: boolean;

    @Column({ type: 'varchar' }) url: string;

    @Column({ type: 'jsonb', name: 'gpsr_information' }) gpsrInformation: any;

    @Column({ type: 'jsonb' }) history: any;

    @Column({ type: 'boolean', name: 'new_catalog' }) newCatalog: boolean;

    @Column({ type: 'varchar' }) version: string;

    @Column({ type: 'text', name: 'product_white_label_image', nullable: true })
    productWhiteLabelImage: string | null;

    @Column({ type: 'varchar', default: 'DE', length: 5 }) region: string;

    @CreateDateColumn({
        type: 'timestamptz',
        default: () => 'CURRENT_TIMESTAMP',
        precision: 3,
    })
    createdAt: Date;

    @UpdateDateColumn({
        type: 'timestamptz',
        default: () => 'CURRENT_TIMESTAMP',
        precision: 3,
    })
    updatedAt: Date;

    @ManyToMany(() => FlyerCategory)
    @JoinTable({
        name: 'flyer_product_categories',
        joinColumn: { name: 'product_id', referencedColumnName: 'id' },
        inverseJoinColumn: { name: 'category_id', referencedColumnName: 'id' },
    })
    categories: FlyerCategory[];
}
